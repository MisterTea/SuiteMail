//! Calendar operations share the mail transport and delegated OAuth session.
use super::*;
use serde_json::{json, Value};

fn checked(root: &Node) -> Result<(), String> {
    let messages = response_messages(root);
    if messages.is_empty() {
        return Err("Exchange returned no calendar response.".into());
    }
    for message in messages {
        if let Some(error) = response_failure(message) {
            return Err(error);
        }
    }
    Ok(())
}

fn text(node: &Node, field: &str) -> Option<String> {
    node.child(field).map(|n| n.text.clone())
}

fn can_create_in_folder(node: &Node) -> bool {
    node.child("EffectiveRights")
        .and_then(|rights| rights.child("CreateContents"))
        .map(|value| value.text == "true")
        .unwrap_or(false)
}

fn event(node: &Node) -> Result<Value, String> {
    let id = node.child("ItemId").ok_or("Calendar item has no ID.")?;
    let timestamp = |field| {
        text(node, field).and_then(|s| ews_time_ms(&s)).map(|ms| ms / 1000)
            .ok_or_else(|| format!("Calendar item has invalid {field}."))
    };
    let mut attendees = Vec::new();
    for group in ["RequiredAttendees", "OptionalAttendees", "Resources"] {
        if let Some(list) = node.child(group) {
            for attendee in list.children("Attendee") {
                if let Some(mailbox) = attendee.child("Mailbox") {
                    let status = match text(attendee, "ResponseType").as_deref() {
                        Some("Accept") | Some("Organizer") => "accepted",
                        Some("Decline") => "declined",
                        Some("Tentative") => "tentative",
                        _ => "needsAction",
                    };
                    attendees.push(json!({
                        "email": text(mailbox, "EmailAddress"),
                        "displayName": text(mailbox, "Name"),
                        "responseStatus": status,
                    }));
                }
            }
        }
    }
    Ok(json!({
        "remoteEventId": id.attr("Id").ok_or("Calendar item has empty ID.")?,
        "uid": text(node, "UID"),
        "etag": id.attr("ChangeKey"),
        "summary": text(node, "Subject"),
        "description": text(node, "Body"),
        "location": text(node, "Location"),
        "startTime": timestamp("Start")?,
        "endTime": timestamp("End")?,
        "isAllDay": text(node, "IsAllDayEvent").as_deref() == Some("true"),
        "status": if text(node, "IsCancelled").as_deref() == Some("true") { "cancelled" } else { "confirmed" },
        "organizerEmail": node.child("Organizer").and_then(|o| o.child("Mailbox")).and_then(|m| text(m, "EmailAddress")),
        "attendeesJson": serde_json::to_string(&attendees).map_err(|e| e.to_string())?,
        "htmlLink": null, "icalData": null,
    }))
}

/// CalendarItem body for CreateItem. A supplied UID is the iCalendar UID so a
/// later import of the same file refers to the same Exchange appointment.
fn calendar_item_xml(input: &Value) -> Result<String, String> {
    let mut xml = fields(input)?.into_iter().map(|(_, xml)| xml).collect::<String>();
    if let Some(uid) = input.get("uid").and_then(|value| value.as_str()).filter(|uid| !uid.is_empty()) {
        xml.push_str(&format!("<t:UID>{}</t:UID>", xml_escape(uid)));
    }
    if let Some(attendees) = input.get("attendees") {
        let attendees = attendees.as_array().ok_or("Invalid attendees.")?;
        if !attendees.is_empty() {
            xml.push_str("<t:RequiredAttendees>");
            for attendee in attendees {
                let email = attendee["email"].as_str().ok_or("Invalid attendee email.")?;
                let response = attendee.get("responseStatus").and_then(|value| value.as_str()).and_then(ews_response_type)
                    .map(|kind| format!("<t:ResponseType>{kind}</t:ResponseType>")).unwrap_or_default();
                xml.push_str(&format!("<t:Attendee><t:Mailbox><t:EmailAddress>{}</t:EmailAddress></t:Mailbox>{response}</t:Attendee>", xml_escape(email)));
            }
            xml.push_str("</t:RequiredAttendees>");
        }
    }
    xml.push_str("<t:StartTimeZone Id=\"UTC\"/><t:EndTimeZone Id=\"UTC\"/>");
    Ok(xml)
}

fn invitation_mode(input: &Value) -> &'static str {
    if input.get("notifyAttendees").and_then(|value| value.as_bool()) == Some(false) {
        "SendToNone"
    } else {
        "SendToAllAndSaveCopy"
    }
}

fn ews_response_type(status: &str) -> Option<&'static str> {
    match status {
        "accepted" => Some("Accept"),
        "declined" => Some("Decline"),
        "tentative" => Some("Tentative"),
        "needsAction" => Some("NoResponseReceived"),
        _ => None,
    }
}

fn response_item_name(response: &str) -> Result<&'static str, String> {
    match response {
        "accepted" => Ok("AcceptItem"),
        "declined" => Ok("DeclineItem"),
        "tentative" => Ok("TentativelyAcceptItem"),
        _ => Err("Unknown attendance response.".into()),
    }
}

/// Accept, decline, or tentatively accept a calendar item. SendAndSaveCopy is
/// Exchange's meeting response; a failed response falls back to storing
/// MyResponseType without mailing the organizer.
pub async fn respond(token: &str, anchor: &str, id: &str, change_key: Option<&str>, response: &str, notify: bool) -> Result<Value, String> {
    let body = attendance_request(id, change_key, response, notify)?;
    let delivered = match ews_call(token, anchor, "CreateItem", body).await {
        Ok(root) if checked(&root).is_ok() => notify,
        _ => {
            let kind = ews_response_type(response).ok_or_else(|| "Unknown attendance response.".to_string())?;
            let id = xml_escape(&assert_id(id, "Event ID")?);
            let key = change_key.filter(|key| !key.is_empty()).map(|key| format!(" ChangeKey=\"{}\"", xml_escape(key))).unwrap_or_default();
            let update = format!("<m:UpdateItem ConflictResolution=\"NeverOverwrite\" MessageDisposition=\"SaveOnly\" SendMeetingInvitationsOrCancellations=\"SendToNone\"><m:ItemChanges><t:ItemChange><t:ItemId Id=\"{id}\"{key}/><t:Updates><t:SetItemField><t:FieldURI FieldURI=\"calendar:MyResponseType\"/><t:CalendarItem><t:MyResponseType>{kind}</t:MyResponseType></t:CalendarItem></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>");
            let root = ews_call(token, anchor, "UpdateItem", update).await?;
            checked(&root)?;
            false
        }
    };
    Ok(json!({ "organizerNotified": delivered, "event": null }))
}

fn attendance_request(id: &str, change_key: Option<&str>, response: &str, notify: bool) -> Result<String, String> {
    let tag = response_item_name(response)?;
    let id = xml_escape(&assert_id(id, "Event ID")?);
    let key = change_key.filter(|key| !key.is_empty()).map(|key| format!(" ChangeKey=\"{}\"", xml_escape(key))).unwrap_or_default();
    let disposition = if notify { "SendAndSaveCopy" } else { "SaveOnly" };
    Ok(format!("<m:CreateItem MessageDisposition=\"{disposition}\"><m:Items><t:{tag}><t:ReferenceItemId Id=\"{id}\"{key}/></t:{tag}></m:Items></m:CreateItem>"))
}

fn folder_ref(id: &str) -> Result<String, String> {
    Ok(format!("<t:FolderId Id=\"{}\"/>", xml_escape(&assert_id(id, "Calendar ID")?)))
}

async fn get_events(token: &str, anchor: &str, ids: &[String]) -> Result<Vec<Value>, String> {
    let mut events = Vec::new();
    for batch in ids.chunks(50) {
        let refs = batch.iter().map(|id| format!("<t:ItemId Id=\"{}\"/>", xml_escape(id))).collect::<String>();
        let root = ews_call(token, anchor, "GetItem", format!(
            "<m:GetItem><m:ItemShape><t:BaseShape>AllProperties</t:BaseShape><t:BodyType>Text</t:BodyType></m:ItemShape><m:ItemIds>{refs}</m:ItemIds></m:GetItem>"
        )).await?;
        checked(&root)?;
        for message in response_messages(&root) {
            if let Some(items) = message.find("Items") {
                for item in items.children("CalendarItem") {
                    events.push(event(item)?);
                }
            }
        }
    }
    Ok(events)
}

pub async fn list(token: &str, anchor: &str) -> Result<Value, String> {
    let root = ews_call(token, anchor, "GetFolder", "<m:GetFolder><m:FolderShape><t:BaseShape>Default</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI=\"folder:EffectiveRights\"/></t:AdditionalProperties></m:FolderShape><m:FolderIds><t:DistinguishedFolderId Id=\"calendar\"/></m:FolderIds></m:GetFolder>".into()).await?;
    checked(&root)?;
    let primary = root.find("CalendarFolder").ok_or("Exchange returned no default calendar.")?;
    let primary_id = primary.child("FolderId").and_then(|n| n.attr("Id")).ok_or("Calendar has no ID.")?;
    let mut calendars = vec![json!({"remoteId": primary_id, "displayName": text(primary, "DisplayName"), "color": null, "isPrimary": true, "canCreate": can_create_in_folder(primary)})];
    for page in 0..100 {
        let offset = page * 100;
        let root = ews_call(token, anchor, "FindFolder", format!(
            "<m:FindFolder Traversal=\"Deep\"><m:FolderShape><t:BaseShape>Default</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI=\"folder:EffectiveRights\"/></t:AdditionalProperties></m:FolderShape><m:IndexedPageFolderView MaxEntriesReturned=\"100\" Offset=\"{offset}\" BasePoint=\"Beginning\"/><m:ParentFolderIds><t:DistinguishedFolderId Id=\"msgfolderroot\"/></m:ParentFolderIds></m:FindFolder>"
        )).await?;
        checked(&root)?;
        let page_root = root.find("RootFolder").ok_or("Missing calendar folder page.")?;
        if let Some(folders) = page_root.child("Folders") {
            for folder in folders.children("CalendarFolder") {
                let id = folder.child("FolderId").and_then(|n| n.attr("Id")).ok_or("Calendar has no ID.")?;
                if id != primary_id {
                    calendars.push(json!({"remoteId": id, "displayName": text(folder, "DisplayName"), "color": null, "isPrimary": false, "canCreate": can_create_in_folder(folder)}));
                }
            }
        }
        if page_root.attr("IncludesLastItemInRange") == Some("true") {
            return Ok(json!(calendars));
        }
    }
    Err("Exchange calendar folder limit exceeded.".into())
}

pub async fn fetch(token: &str, anchor: &str, calendar_id: &str, start: &str, end: &str) -> Result<Value, String> {
    validate_datetime(start)?;
    validate_datetime(end)?;
    if ews_time_ms(start) >= ews_time_ms(end) {
        return Err("Calendar end must be after start.".into());
    }
    let folder = folder_ref(calendar_id)?;
    // CalendarView expands recurring meetings, including modified occurrences.
    let root = ews_call(token, anchor, "FindItem", format!(
        "<m:FindItem Traversal=\"Shallow\"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape><m:CalendarView MaxEntriesReturned=\"1000\" StartDate=\"{}\" EndDate=\"{}\"/><m:ParentFolderIds>{folder}</m:ParentFolderIds></m:FindItem>",
        xml_escape(start), xml_escape(end)
    )).await?;
    checked(&root)?;
    let page = root.find("RootFolder").ok_or("Missing calendar event page.")?;
    if page.attr("IncludesLastItemInRange") == Some("false") {
        return Err("EWS_CALENDAR_RANGE_FULL: Choose a smaller calendar range.".into());
    }
    let ids = page.child("Items").map(|items| items.children("CalendarItem")
        .filter_map(|item| item.child("ItemId").and_then(|id| id.attr("Id")).map(String::from))
        .collect::<Vec<_>>()).unwrap_or_default();
    Ok(json!(get_events(token, anchor, &ids).await?))
}

// Ordered to match the CalendarItem schema, rather than JSON key order.
fn fields(input: &Value) -> Result<Vec<(&'static str, String)>, String> {
    let mut result = Vec::new();
    for (key, uri, tag) in [
        ("summary", "item:Subject", "Subject"), ("description", "item:Body", "Body"),
        ("startTime", "calendar:Start", "Start"), ("endTime", "calendar:End", "End"),
        ("isAllDay", "calendar:IsAllDayEvent", "IsAllDayEvent"),
        ("location", "calendar:Location", "Location"),
    ] {
        if let Some(value) = input.get(key) {
            let value = if key == "isAllDay" {
                value.as_bool().ok_or("Invalid all-day flag.")?.to_string()
            } else {
                value.as_str().ok_or("Invalid calendar field.")?.to_string()
            };
            if key == "startTime" || key == "endTime" { validate_datetime(&value)?; }
            let attr = if tag == "Body" { " BodyType=\"Text\"" } else { "" };
            result.push((uri, format!("<t:{tag}{attr}>{}</t:{tag}>", xml_escape(&value))));
        }
    }
    if let (Some(start), Some(end)) = (input["startTime"].as_str(), input["endTime"].as_str()) {
        if ews_time_ms(start) >= ews_time_ms(end) { return Err("Calendar end must be after start.".into()); }
    }
    Ok(result)
}

pub async fn save(token: &str, anchor: &str, calendar_id: &str, id: Option<&str>, change_key: Option<&str>, input: &Value) -> Result<Value, String> {
    let fields = fields(input)?;
    let (action, body) = if let Some(id) = id {
        let id = xml_escape(&assert_id(id, "Event ID")?);
        let key = change_key.map(|key| format!(" ChangeKey=\"{}\"", xml_escape(key))).unwrap_or_default();
        let updates = fields.iter().map(|(uri, xml)| format!("<t:SetItemField><t:FieldURI FieldURI=\"{uri}\"/><t:CalendarItem>{xml}</t:CalendarItem></t:SetItemField>")).collect::<String>();
        if updates.is_empty() { return Err("No calendar changes supplied.".into()); }
        ("UpdateItem", format!("<m:UpdateItem ConflictResolution=\"NeverOverwrite\" MessageDisposition=\"SaveOnly\" SendMeetingInvitationsOrCancellations=\"SendToAllAndSaveCopy\"><m:ItemChanges><t:ItemChange><t:ItemId Id=\"{id}\"{key}/><t:Updates>{updates}</t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>"))
    } else {
        for key in ["summary", "startTime", "endTime"] {
            if input[key].as_str().is_none() { return Err(format!("Missing calendar {key}.")); }
        }
        let folder = folder_ref(calendar_id)?;
        let xml = calendar_item_xml(input)?;
        let send = invitation_mode(input);
        ("CreateItem", format!("<m:CreateItem SendMeetingInvitations=\"{send}\"><m:SavedItemFolderId>{folder}</m:SavedItemFolderId><m:Items><t:CalendarItem>{xml}</t:CalendarItem></m:Items></m:CreateItem>"))
    };
    let root = ews_call(token, anchor, action, body).await?;
    checked(&root)?;
    let id = root.find("ItemId").and_then(|n| n.attr("Id")).ok_or("Exchange did not return the saved event ID.")?;
    get_events(token, anchor, &[id.into()]).await?.into_iter().next().ok_or("Saved calendar event was not returned.".into())
}

pub async fn delete(token: &str, anchor: &str, id: &str, change_key: Option<&str>) -> Result<(), String> {
    let id = xml_escape(&assert_id(id, "Event ID")?);
    let key = change_key.map(|key| format!(" ChangeKey=\"{}\"", xml_escape(key))).unwrap_or_default();
    let root = ews_call(token, anchor, "DeleteItem", format!(
        "<m:DeleteItem DeleteType=\"MoveToDeletedItems\" SendMeetingCancellations=\"SendToAllAndSaveCopy\" AffectedTaskOccurrences=\"SpecifiedOccurrenceOnly\"><m:ItemIds><t:ItemId Id=\"{id}\"{key}/></m:ItemIds></m:DeleteItem>"
    )).await?;
    checked(&root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_creation_requires_folder_permission() {
        let folder = parse_xml("<CalendarFolder><EffectiveRights><CreateContents>true</CreateContents></EffectiveRights></CalendarFolder>").unwrap();
        assert!(can_create_in_folder(folder.find("CalendarFolder").unwrap()));
        let folder = parse_xml("<CalendarFolder><EffectiveRights><CreateContents>false</CreateContents></EffectiveRights></CalendarFolder>").unwrap();
        assert!(!can_create_in_folder(folder.find("CalendarFolder").unwrap()));
        let folder = parse_xml("<CalendarFolder/>").unwrap();
        assert!(!can_create_in_folder(folder.find("CalendarFolder").unwrap()));
    }

    #[test]
    fn calendar_item_maps_occurrence_times_and_attendees() {
        let root = parse_xml(r#"<t:CalendarItem xmlns:t="urn:test">
          <t:ItemId Id="occurrence-id" ChangeKey="version-2"/>
          <t:Subject>A &amp; B</t:Subject><t:Body BodyType="Text">Agenda</t:Body>
          <t:Start>2026-11-22T09:00:00-06:00</t:Start><t:End>2026-11-22T16:00:00Z</t:End>
          <t:UID>series-uid</t:UID><t:IsAllDayEvent>false</t:IsAllDayEvent>
          <t:Organizer><t:Mailbox><t:EmailAddress>organizer@example.com</t:EmailAddress></t:Mailbox></t:Organizer>
          <t:RequiredAttendees><t:Attendee><t:Mailbox><t:EmailAddress>guest@example.com</t:EmailAddress></t:Mailbox><t:ResponseType>Accept</t:ResponseType></t:Attendee></t:RequiredAttendees>
        </t:CalendarItem>"#).unwrap();
        let mapped = event(root.find("CalendarItem").unwrap()).unwrap();
        assert_eq!(mapped["remoteEventId"], "occurrence-id");
        assert_eq!(mapped["etag"], "version-2");
        assert_eq!(mapped["summary"], "A & B");
        assert_eq!(mapped["startTime"], ews_time_ms("2026-11-22T15:00:00Z").unwrap() / 1000);
        let attendees: Value = serde_json::from_str(mapped["attendeesJson"].as_str().unwrap()).unwrap();
        assert_eq!(attendees[0]["responseStatus"], "accepted");
        assert_eq!(mapped["organizerEmail"], "organizer@example.com");
    }

    #[test]
    fn attendance_request_uses_exchange_reply_items() {
        let xml = attendance_request("abc", Some("v1"), "tentative", true).unwrap();
        assert!(xml.contains("<t:TentativelyAcceptItem>"));
        assert!(xml.contains("MessageDisposition=\"SendAndSaveCopy\""));
        assert!(xml.contains("ChangeKey=\"v1\""));
        let quiet = attendance_request("abc", None, "declined", false).unwrap();
        assert!(quiet.contains("MessageDisposition=\"SaveOnly\""));
        assert!(quiet.contains("<t:DeclineItem>"));
        assert!(attendance_request("abc", None, "maybe", true).is_err());
    }

    #[test]
    fn imported_attendee_is_needs_action_and_does_not_send_invitations() {
        let input = json!({
            "summary": "Visit",
            "startTime": "2026-12-15T17:00:00Z",
            "endTime": "2026-12-15T18:00:00Z",
            "notifyAttendees": false,
            "attendees": [{"email": "me@example.com", "responseStatus": "needsAction"}],
        });
        assert_eq!(invitation_mode(&input), "SendToNone");
        let xml = calendar_item_xml(&input).unwrap();
        assert!(xml.contains("me@example.com"));
        assert!(xml.contains("<t:ResponseType>NoResponseReceived</t:ResponseType>"));
    }

    #[test]
    fn create_item_keeps_and_escapes_ics_uid() {
        let xml = calendar_item_xml(&json!({
            "summary": "Visit",
            "startTime": "2026-12-15T17:00:00Z",
            "endTime": "2026-12-15T18:00:00Z",
            "uid": "appt-1@clinic.example",
        })).unwrap();
        assert!(xml.contains("<t:UID>appt-1@clinic.example</t:UID>"));
        let escaped = calendar_item_xml(&json!({
            "summary": "Visit",
            "startTime": "2026-12-15T17:00:00Z",
            "endTime": "2026-12-15T18:00:00Z",
            "uid": "a<b>&c",
        })).unwrap();
        assert!(escaped.contains("<t:UID>a&lt;b&gt;&amp;c</t:UID>"));
    }

    #[test]
    fn fields_escape_xml_and_preserve_empty_edits() {
        let input = json!({"summary": "A < B & C", "description": "", "isAllDay": false, "location": ""});
        let xml = fields(&input).unwrap().into_iter().map(|(_, xml)| xml).collect::<String>();
        assert!(xml.contains("A &lt; B &amp; C"));
        assert!(xml.contains("<t:Body BodyType=\"Text\"></t:Body>"));
        assert!(xml.contains("<t:IsAllDayEvent>false</t:IsAllDayEvent>"));
        assert!(fields(&json!({"startTime": "bad"})).is_err());
        assert!(fields(&json!({"startTime": "2026-11-23T00:00:00Z", "endTime": "2026-11-22T00:00:00Z"})).is_err());
    }

    #[test]
    fn calendar_faults_are_not_treated_as_empty_success() {
        let root = parse_xml("<ResponseMessages><FindItemResponseMessage><ResponseCode>ErrorAccessDenied</ResponseCode><MessageText>Denied</MessageText></FindItemResponseMessage></ResponseMessages>").unwrap();
        assert_eq!(checked(&root).unwrap_err(), "ErrorAccessDenied: Denied");
        assert!(checked(&parse_xml("<Empty/>").unwrap()).is_err());
    }
}
