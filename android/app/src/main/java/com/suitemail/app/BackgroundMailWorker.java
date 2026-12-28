package com.suitemail.app;

import android.accounts.Account;
import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.work.*;
import com.getcapacitor.JSObject;
import com.google.android.gms.auth.api.identity.*;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;
import org.json.*;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/** Runs with an application Context only: no Activity, WebView, password, or refresh token. */
public class BackgroundMailWorker extends Worker {
    private static final Set<String> syncingGmailAccounts = ConcurrentHashMap.newKeySet();
    private final Context context;
    private final SharedPreferences prefs;
    private final BackgroundMailStore store;
    private final boolean pushOnly;
    private long nextRequest=0;
    private long deadline;
    private String currentAccount="";
    private String token;
    private String email;
    private static final String GMAIL_URL="https://gmail.googleapis.com/gmail/v1/users/me";
    private static final String GMAIL_BATCH_URL="https://www.googleapis.com/batch/gmail/v1";
    static final int MAX_DOWNLOADS_PER_RUN=80;
    static final int GMAIL_BURST_UNITS=1000;
    static final int GMAIL_BATCH_LIMIT=50;
    private static class Paused extends Exception {}
    private static class BudgetExpired extends Paused {}
    static class Reconnect extends Exception {}
    private static class HttpError extends IOException {
        final int status;
        HttpError(int status){super("Google HTTP "+status);this.status=status;}
    }
    public BackgroundMailWorker(@NonNull Context context,@NonNull WorkerParameters parameters){
        super(context,parameters);this.context=context;this.prefs=BackgroundMailScheduler.prefs(context);this.store=new BackgroundMailStore(context);
        pushOnly = getInputData().getBoolean(BackgroundMailScheduler.PUSH_ONLY, false);
    }
    private void check() throws Paused {
        if(isStopped() || BackgroundMailScheduler.foreground || !BackgroundMailScheduler.enabled(context))throw new Paused();
        if (deadline > 0 && android.os.SystemClock.elapsedRealtime() >= deadline) throw new BudgetExpired();
    }
    private void save(String key,JSONObject state) throws IOException {
        if(!prefs.edit().putString(key,state.toString()).commit())throw new IOException("Cannot save sync progress");
    }
    static final String DEBUG_GMAIL_URL="debug_background_gmail_url";
    static final String DEBUG_ACCESS_TOKEN="debug_background_access_token";
    private boolean debuggable(){return (context.getApplicationInfo().flags&android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0;}
    private void authorize() throws Exception {
        // Debug builds only: lets an emulator test run against a local Gmail stand-in.
        if(debuggable() && prefs.contains(DEBUG_ACCESS_TOKEN)){token=prefs.getString(DEBUG_ACCESS_TOKEN,"");return;}
        AuthorizationRequest request=AuthorizationRequest.builder().setAccount(new Account(email,"com.google"))
            .setRequestedScopes(Collections.singletonList(new Scope(GoogleAccountsPlugin.MAIL_SCOPE))).build();
        AuthorizationResult result=Tasks.await(Identity.getAuthorizationClient(context).authorize(request),30,TimeUnit.SECONDS);
        // Never launch a resolution/consent UI from background work.
        if(result.hasResolution() || result.getAccessToken()==null || !result.getGrantedScopes().contains(GoogleAccountsPlugin.MAIL_SCOPE))throw new Reconnect();
        token=result.getAccessToken();
    }
    private JSONObject request(String resource,int cost) throws Exception {return request(resource,cost,false);}
    private JSONObject request(String resource,int cost,boolean retried) throws Exception {
        check();long until=Math.max(nextRequest,prefs.getLong("cooldown:"+currentAccount,0));
        if(until-System.currentTimeMillis()>10_000)throw new HttpError(429);
        while(System.currentTimeMillis()<until){check();Thread.sleep(Math.max(1,Math.min(200,until-System.currentTimeMillis())));}
        nextRequest=System.currentTimeMillis()+cost*40L/3; // 4,500 units/minute, the foreground budget (Gmail allows 6,000).
        String base=debuggable()?prefs.getString(DEBUG_GMAIL_URL,GMAIL_URL):GMAIL_URL;
        HttpURLConnection connection=(HttpURLConnection)new URL(base+resource).openConnection();
        connection.setConnectTimeout(15000);connection.setReadTimeout(20000);connection.setRequestProperty("Authorization","Bearer "+token);
        connection.setInstanceFollowRedirects(false);
        int status;String body;
        try {
            status=connection.getResponseCode();
            InputStream stream=status<400?connection.getInputStream():connection.getErrorStream();
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();
            if(stream!=null){try(InputStream input=stream){byte[] buffer=new byte[8192];int count;while((count=input.read(buffer))!=-1)bytes.write(buffer,0,count);}}
            body=bytes.toString("UTF-8");
            if(status==429 || (status==403 && (body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded") || body.contains("RATE_LIMIT_EXCEEDED")))){
                long delay=60000;String retry=connection.getHeaderField("Retry-After");
                try{if(retry!=null)delay=Math.max(delay,Long.parseLong(retry)*1000);}catch(NumberFormatException ignored){}
                prefs.edit().putLong("cooldown:"+currentAccount,System.currentTimeMillis()+delay).commit();throw new HttpError(429);
            }
        } finally {connection.disconnect();}
        if(status==401 && !retried){
            Tasks.await(Identity.getAuthorizationClient(context).clearToken(ClearTokenRequest.builder().setToken(token).build()),20,TimeUnit.SECONDS);
            authorize();return request(resource,cost,true);
        }
        if(status<200 || status>=300)throw new HttpError(status);
        return new JSONObject(body);
    }

    static int entryCost(String entry) {
        return entry.startsWith(SINGLE_MESSAGE) ? 60 : 120;
    }

    static String entryResourcePath(String entry) {
        try {
            if (entry.startsWith(SINGLE_MESSAGE)) {
                String messageId = entry.substring(SINGLE_MESSAGE.length());
                return "/messages/" + URLEncoder.encode(messageId, "UTF-8") + "?format=full";
            }
            return "/threads/" + URLEncoder.encode(entry, "UTF-8") + "?format=full";
        } catch (UnsupportedEncodingException e) {
            if (entry.startsWith(SINGLE_MESSAGE)) {
                return "/messages/" + entry.substring(SINGLE_MESSAGE.length()) + "?format=full";
            }
            return "/threads/" + entry + "?format=full";
        }
    }

    static List<String> selectBatchEntries(JSONArray pending, int maxCount, int maxCost) throws JSONException {
        List<String> batch = new ArrayList<>();
        int limit = Math.min(Math.max(0, maxCount), GMAIL_BATCH_LIMIT);
        int cost = 0;
        for (int i = 0; i < pending.length() && batch.size() < limit; i++) {
            String entry = pending.getString(i);
            int c = entryCost(entry);
            if (!batch.isEmpty() && cost + c > maxCost) break;
            batch.add(entry);
            cost += c;
        }
        return batch;
    }

    static String buildBatchBody(String boundary, List<String> entries) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < entries.size(); i++) {
            sb.append("--").append(boundary).append("\r\n")
              .append("Content-Type: application/http\r\n")
              .append("Content-ID: <").append(i).append(">\r\n\r\n")
              .append("GET /gmail/v1/users/me").append(entryResourcePath(entries.get(i))).append("\r\n\r\n");
        }
        sb.append("--").append(boundary).append("--\r\n");
        return sb.toString();
    }

    private static boolean isRateLimitStatus(int status, String body) {
        return status == 429 || (status == 403 && body != null
            && (body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded") || body.contains("RATE_LIMIT_EXCEEDED")));
    }

    private Map<String, BackgroundBackfillWorker.BatchPart> requestBatch(List<String> entries, int totalCost, boolean retried) throws Exception {
        check();
        long until = Math.max(nextRequest, prefs.getLong("cooldown:" + currentAccount, 0));
        if (until - System.currentTimeMillis() > 10_000) throw new HttpError(429);
        while (System.currentTimeMillis() < until) {
            check();
            Thread.sleep(Math.max(1, Math.min(200, until - System.currentTimeMillis())));
        }
        nextRequest = System.currentTimeMillis() + totalCost * 40L / 3;
        String boundary = "suitemail_bg_" + Long.toHexString(System.nanoTime());
        byte[] payload = buildBatchBody(boundary, entries).getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = (HttpURLConnection) new URL(GMAIL_BATCH_URL).openConnection();
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(25000);
        connection.setRequestProperty("Authorization", "Bearer " + token);
        connection.setRequestProperty("Content-Type", "multipart/mixed; boundary=" + boundary);
        connection.setInstanceFollowRedirects(false);
        int status;
        String contentType;
        String body;
        try {
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payload);
            }
            status = connection.getResponseCode();
            contentType = connection.getContentType();
            InputStream stream = status < 400 ? connection.getInputStream() : connection.getErrorStream();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            if (stream != null) {
                try (InputStream input = stream) {
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
                }
            }
            body = bytes.toString("UTF-8");
            if (isRateLimitStatus(status, body)) {
                long delay = 60000;
                String retry = connection.getHeaderField("Retry-After");
                try { if (retry != null) delay = Math.max(delay, Long.parseLong(retry) * 1000); } catch (NumberFormatException ignored) {}
                prefs.edit().putLong("cooldown:" + currentAccount, System.currentTimeMillis() + delay).commit();
                throw new HttpError(429);
            }
        } finally {
            connection.disconnect();
        }
        if (status == 401 && !retried) {
            Tasks.await(Identity.getAuthorizationClient(context).clearToken(ClearTokenRequest.builder().setToken(token).build()), 20, TimeUnit.SECONDS);
            authorize();
            return requestBatch(entries, totalCost, true);
        }
        if (status < 200 || status >= 300) throw new HttpError(status);
        return BackgroundBackfillWorker.parseBatchResponse(contentType, body);
    }
    private String frontendCursor(String accountId,String historyId){
        // Read the more recent foreground-backfill cursor if the account's initial download is unfinished.
        if(historyId!=null && !historyId.isEmpty())return historyId;
        try{
            JSONArray rows=AppDatabase.select(context,"SELECT value FROM settings WHERE key=$1","gmail_initial_sync:"+accountId);
            if(rows.length()>0)return new JSONObject(rows.getJSONObject(0).getString("value")).optString("historyId","");
        }catch(Exception ignored){}
        return "";
    }
    private JSONObject bootstrap(String cursor) throws Exception {
        if(cursor.isEmpty())cursor=request("/profile?fields=historyId",1).getString("historyId");
        JSONObject state=new JSONObject().put("cursor",cursor).put("bootstrap",true);
        JSONArray threads=request("/threads?labelIds=INBOX&maxResults=5&fields=threads(id)",10).optJSONArray("threads");
        JSONArray pending=new JSONArray();if(threads!=null)for(int i=0;i<threads.length();i++)pending.put(threads.getJSONObject(i).getString("id"));
        return state.put("pending",pending);
    }
    static final String SINGLE_MESSAGE="m:";
    /**
     * Download entries for one history page, newest thread first. A thread whose only new message is its first
     * message (Gmail thread IDs equal their first message's ID) is a new conversation and is fetched as that one
     * message; any other thread with new mail is fetched whole.
     */
    static List<String> downloadsFor(JSONObject changes) throws JSONException {
        LinkedHashMap<String,LinkedHashSet<String>> added=new LinkedHashMap<>();
        JSONArray history=changes.optJSONArray("history");
        if(history!=null)for(int i=0;i<history.length();i++){
            JSONArray messages=history.getJSONObject(i).optJSONArray("messagesAdded");
            if(messages!=null)for(int j=0;j<messages.length();j++){
                JSONObject message=messages.getJSONObject(j).getJSONObject("message");
                String threadId=message.getString("threadId");
                LinkedHashSet<String> ids=added.remove(threadId);if(ids==null)ids=new LinkedHashSet<>();
                ids.add(message.getString("id"));added.put(threadId,ids); // Re-insert so the latest activity sorts last.
            }
        }
        List<String> result=new ArrayList<>();
        for(Map.Entry<String,LinkedHashSet<String>> thread:added.entrySet()){
            Set<String> ids=thread.getValue();
            result.add(ids.size()==1 && ids.contains(thread.getKey())?SINGLE_MESSAGE+thread.getKey():thread.getKey());
        }
        Collections.reverse(result);
        return result;
    }
    /** Shape one message like a threads.get result; `partial` tells the app not to replace a thread it already has. */
    static JSONObject singleMessageThread(JSONObject message) throws JSONException {
        return new JSONObject().put("id",message.getString("threadId")).put("historyId",message.optString("historyId",""))
            .put("partial",true).put("messages",new JSONArray().put(message));
    }
    static final class NotifiableMessage {
        final String messageId;
        final String threadId;
        final String fromName;
        final String fromAddress;
        final String subject;
        final String snippet;
        final long timestampMs;
        final String listUnsubscribe;
        final String listUnsubscribePost;
        private final Supplier<String> body;

        NotifiableMessage(String messageId,String threadId,String fromName,String fromAddress,String subject,String snippet,long timestampMs,Supplier<String> body){
            this(messageId,threadId,fromName,fromAddress,subject,snippet,timestampMs,"","",body);
        }

        NotifiableMessage(String messageId,String threadId,String fromName,String fromAddress,String subject,String snippet,long timestampMs,String listUnsubscribe,String listUnsubscribePost,Supplier<String> body){
            this.messageId=messageId;this.threadId=threadId;this.fromName=fromName;this.fromAddress=fromAddress;
            this.subject=subject;this.snippet=snippet;this.timestampMs=timestampMs;
            this.listUnsubscribe=listUnsubscribe==null?"":listUnsubscribe.trim();
            this.listUnsubscribePost=listUnsubscribePost==null?"":listUnsubscribePost.trim();
            this.body=body;
        }

        String senderForSummary() {
            String name = fromName == null ? "" : fromName.trim();
            if (!name.isEmpty() && !"New mail".equalsIgnoreCase(name)) return name;
            String address = fromAddress == null ? "" : fromAddress.trim();
            return address.isEmpty() ? "Unknown" : address;
        }

        String preview(Context context, SummaryMode mode) {
            if (mode != SummaryMode.NONE) {
                try {
                    String rawBody = body.get();
                    String summarySubject = MailSummarizer.stripReplyPrefix(subject);
                    String modelBody = mode == SummaryMode.MODEL
                        ? MailSummarizer.formatSingleMessageForModel(senderForSummary(), rawBody)
                        : rawBody;
                    String summary = MailSummarizer.summarize(
                        context, summarySubject, rawBody, modelBody, mode == SummaryMode.MODEL, true).text();
                    if (!summary.isEmpty()) return summary;
                } catch (RuntimeException malformedBody) {
                    // Preserve delivery if a provider sends a body the preview cannot parse.
                }
            }
            return snippet;
        }
    }
    private static final int MAX_INDIVIDUAL_NOTIFICATIONS=7;

    static String[] parseSender(String fromHeader){
        if(fromHeader==null)return new String[]{"New mail",""};
        String trimmed=fromHeader.trim();
        int lt=trimmed.lastIndexOf('<');int gt=trimmed.lastIndexOf('>');
        if(lt>=0 && gt>lt){
            String address=trimmed.substring(lt+1,gt).trim().toLowerCase(Locale.US);
            String name=trimmed.substring(0,lt).trim();
            if(name.startsWith("\"") && name.endsWith("\"") && name.length()>=2)name=name.substring(1,name.length()-1).trim();
            return new String[]{name.isEmpty()?(address.isEmpty()?"New mail":address):name,address};
        }
        String address=trimmed.toLowerCase(Locale.US);
        return new String[]{trimmed.isEmpty()?"New mail":trimmed,address};
    }

    static boolean isWithinQuietHours(String start,String end,int hour,int minute){
        if(start==null || end==null || start.isEmpty() || end.isEmpty() || start.equals(end))return false;
        String now=String.format(Locale.US,"%02d:%02d",hour,minute);
        return start.compareTo(end)<0
            ?(now.compareTo(start)>=0 && now.compareTo(end)<0)
            :(now.compareTo(start)>=0 || now.compareTo(end)<0);
    }

    private static String headerValue(JSONObject message,String name){
        JSONObject payload=message.optJSONObject("payload");
        if(payload==null)return "";
        JSONArray headers=payload.optJSONArray("headers");
        if(headers==null)return "";
        for(int i=0;i<headers.length();i++){
            JSONObject h=headers.optJSONObject(i);
            if(h!=null && name.equalsIgnoreCase(h.optString("name","")))return h.optString("value","");
        }
        return "";
    }

    private static boolean hasLabel(JSONArray labels,String target){
        if(labels==null)return false;
        for(int i=0;i<labels.length();i++)if(target.equals(labels.optString(i,"")))return true;
        return false;
    }

    static NotifiableMessage extractNotifiableMessage(JSONObject threadOrMessage,String accountEmail){
        if(threadOrMessage==null)return null;
        JSONObject message=threadOrMessage;
        JSONArray messages=threadOrMessage.optJSONArray("messages");
        if(messages!=null && messages.length()>0){
            message=messages.optJSONObject(messages.length()-1);
        }
        if(message==null)return null;
        JSONArray labels=message.optJSONArray("labelIds");
        if(!hasLabel(labels,"INBOX") || !hasLabel(labels,"UNREAD"))return null;
        if(hasLabel(labels,"SENT") || hasLabel(labels,"DRAFT") || hasLabel(labels,"TRASH") || hasLabel(labels,"SPAM"))return null;
        String messageId=message.optString("id","");
        String threadId=message.optString("threadId",threadOrMessage.optString("id",""));
        if(messageId.isEmpty() || threadId.isEmpty())return null;
        String[] sender=parseSender(headerValue(message,"From"));
        if(accountEmail!=null && !accountEmail.isEmpty() && sender[1].equalsIgnoreCase(accountEmail.trim()))return null;
        String subject=headerValue(message,"Subject").trim();
        String snippet=message.optString("snippet","").replaceAll("\\s+"," ").trim();
        long timestampMs=-1L;
        try{timestampMs=Long.parseLong(message.optString("internalDate","-1"));}catch(NumberFormatException ignored){}
        String listUnsubscribe=headerValue(message,"List-Unsubscribe").trim();
        String listUnsubscribePost=headerValue(message,"List-Unsubscribe-Post").trim();
        JSONObject payload = message.optJSONObject("payload");
        return new NotifiableMessage(messageId,threadId,sender[0],sender[1],subject.isEmpty()?"(No subject)":subject,
            MailNotificationPreview.gmailSnippet(snippet),timestampMs,listUnsubscribe,listUnsubscribePost,() -> MailNotificationPreview.gmailBody(payload));
    }

    private boolean shouldNotifyForAccount(String accountId,String fromAddress){
        if(!MailNotifications.canPost(context))return false;
        try{
            JSONArray enabledRows=AppDatabase.select(context,
                "SELECT value FROM settings WHERE key IN ($1, $2) ORDER BY CASE WHEN key=$1 THEN 0 ELSE 1 END LIMIT 1",
                "notifications_enabled:"+accountId,"notifications_enabled");
            if(enabledRows.length()>0 && "false".equals(AppDatabase.string(enabledRows.getJSONObject(0),"value")))return false;
            JSONArray prefRows=AppDatabase.select(context,"SELECT value FROM settings WHERE key=$1","mail_notification_schedule:"+accountId);
            if(prefRows.length()>0){
                String raw=AppDatabase.string(prefRows.getJSONObject(0),"value");
                if(raw!=null && !raw.isEmpty()){
                    JSONObject pref=new JSONObject(raw);
                    if(!pref.optBoolean("enabled",true))return false;
                    if(pref.optBoolean("quiet",false)){
                        Calendar cal=Calendar.getInstance();
                        if(isWithinQuietHours(pref.optString("start","18:00"),pref.optString("end","09:00"),
                                cal.get(Calendar.HOUR_OF_DAY),cal.get(Calendar.MINUTE))){
                            if(!pref.optBoolean("vipBypass",true) || fromAddress==null || fromAddress.isEmpty())return false;
                            JSONArray vips=AppDatabase.select(context,
                                "SELECT 1 FROM notification_vips WHERE account_id=$1 AND LOWER(email)=$2 LIMIT 1",
                                accountId,fromAddress.toLowerCase(Locale.US));
                            if(vips.length()==0)return false;
                        }
                    }
                }
            }
        }catch(Exception ignored){}
        return true;
    }

    enum SummaryMode { NONE, HEURISTIC, MODEL }

    private SummaryMode summaryMode(String accountId) {
        try {
            JSONArray rows = AppDatabase.select(context,
                "SELECT COALESCE((SELECT value FROM settings WHERE key=$1), "
                    + "(SELECT value FROM settings WHERE key='ai_enabled'), 'true') AS enabled, "
                    + "COALESCE((SELECT value FROM settings WHERE key=$2), "
                    + "(SELECT value FROM settings WHERE key='ai_auto_summarize'), 'true') AS summarize, "
                    + "COALESCE((SELECT value FROM settings WHERE key=$3), "
                    + "(SELECT value FROM settings WHERE key='ai_mediapipe_summaries'), 'true') AS model",
                "ai_enabled:" + accountId, "ai_auto_summarize:" + accountId, "ai_mediapipe_summaries:" + accountId);
            JSONObject settings = rows.getJSONObject(0);
            if ("false".equals(settings.getString("enabled")) || "false".equals(settings.getString("summarize"))) {
                return SummaryMode.NONE;
            }
            return "false".equals(settings.getString("model")) ? SummaryMode.HEURISTIC : SummaryMode.MODEL;
        } catch (Exception unavailable) {
            return SummaryMode.NONE;
        }
    }

    private void notifyNewMessages(String accountId,String accountEmail,List<NotifiableMessage> arrivals,String provider){
        if(BackgroundMailScheduler.foreground || arrivals.isEmpty() || !MailNotifications.canPost(context))return;
        List<NotifiableMessage> fresh=new ArrayList<>();
        for(NotifiableMessage item:arrivals){
            if(!shouldNotifyForAccount(accountId,item.fromAddress))continue;
            boolean claimed = "gmail_api".equals(provider)
                ? MailNotifications.claimGmailArrival(context, accountId, item.messageId)
                : claimNotification(accountId, provider, item.messageId);
            if (!claimed) continue;
            fresh.add(item);
        }
        if(fresh.isEmpty())return;
        if(fresh.size()<=MAX_INDIVIDUAL_NOTIFICATIONS){
            SummaryMode mode = summaryMode(accountId);
            for(NotifiableMessage item:fresh){
                String preview = item.preview(context, mode);
                String body=preview.isEmpty()?item.subject:item.subject+" \u2014 "+preview;
                String largeBody=preview.isEmpty()?null:item.subject+"\n"+preview;
                JSObject extra=new JSObject();
                extra.put("accountId",accountId);
                extra.put("threadId",item.threadId);
                if(!item.messageId.isEmpty())extra.put("messageId",item.messageId);
                if(!item.fromAddress.isEmpty())extra.put("fromAddress",item.fromAddress);
                extra.put("subject",item.subject);
                if(!item.listUnsubscribe.isEmpty())extra.put("listUnsubscribe",item.listUnsubscribe);
                if(!item.listUnsubscribePost.isEmpty())extra.put("listUnsubscribePost",item.listUnsubscribePost);
                int notifId=Math.abs((accountId+":"+item.messageId).hashCode()&0x1fffffff);
                MailNotifications.show(context,notifId,item.fromName,body,largeBody,item.timestampMs,"mailbox:"+accountId,accountEmail,extra,null);
            }
        }else{
            long newest=-1L;
            for(NotifiableMessage item:fresh){
                if(item.timestampMs>newest)newest=item.timestampMs;
            }
            JSObject extra=new JSObject();
            extra.put("accountId",accountId);
            int notifId=Math.abs((accountId+":batch").hashCode()&0x1fffffff);
            MailNotifications.show(context,notifId,accountEmail,fresh.size()+" new emails",null,newest,"mailbox:"+accountId,accountEmail,extra,null);
        }
    }

    private boolean claimNotification(String accountId, String provider, String messageId) {
        if (BackgroundMailScheduler.foreground) {
            android.util.Log.w("SuiteMailDb", "BackgroundMailWorker skipped claimNotification in foreground");
            try { CrashReporter.recordBreadcrumb(context, "bg_fg_guard", "BackgroundMailWorker skipped claimNotification"); } catch (Throwable ignored) {}
            return false;
        }
        if ("imap".equals(provider)) {
            int uidSeparator = messageId.lastIndexOf(':');
            if (uidSeparator <= 5) return false;
            messageId = "imap-" + accountId + "-" + messageId.substring(5, uidSeparator)
                + "-" + messageId.substring(uidSeparator + 1);
        }
        try {
            JSONArray affected = AppDatabase.transaction(context,
                new Object[]{"DELETE FROM background_mail_alerts WHERE account_id=$1 AND notified_at<unixepoch()-604800", accountId},
                new Object[]{
                    "INSERT OR IGNORE INTO background_mail_alerts (account_id,message_id) SELECT $1,$2 "
                        + "WHERE EXISTS (SELECT 1 FROM accounts WHERE id=$1 AND provider=$3 AND is_active=1) "
                        + "AND NOT EXISTS (SELECT 1 FROM messages WHERE account_id=$1 AND id=$2)",
                    accountId, messageId, provider
                }
            );
            return affected.optInt(1) > 0;
        } catch (Exception unavailable) {
            // The foreground will apply any pending migrations and handle the mail notification.
            return false;
        }
    }

    private boolean syncAccount(String id, String accountEmail, String historyId, String pushRegistration) throws Exception {
        if (pushOnly && !GmailPushRegistration.enabled(pushRegistration)) return true;
        if (!syncingGmailAccounts.add(id)) return false;
        try {
            check();
            return syncGmail(id, accountEmail, historyId, pushRegistration);
        } finally {
            syncingGmailAccounts.remove(id);
        }
    }

    private boolean syncGmail(String id, String accountEmail, String historyId, String pushRegistration) throws Exception {
        currentAccount=id;email=accountEmail;authorize();
        if (pushRegistration != null && !prefs.contains(DEBUG_ACCESS_TOKEN)) {
            check();
            try { GmailPushRegistration.renew(context, id, token, pushRegistration); }
            catch (Exception ignored) { /* Check mail even if the optional push registration needs renewal. */ }
        }
        String key="state:"+id;JSONObject state;
        try{state=new JSONObject(prefs.getString(key,"{}"));}catch(JSONException e){state=new JSONObject();}
        if(!state.has("cursor")){state=bootstrap(frontendCursor(id,historyId));save(key,state);}
        long deadline=System.currentTimeMillis()+75_000;int downloaded=0;
        boolean refreshedBatchToken=false;
        List<NotifiableMessage> arrivals=new ArrayList<>();
        try{
            while(System.currentTimeMillis()<deadline){
                check();JSONArray pending=state.optJSONArray("pending");
                if(pending!=null && pending.length()>0){
                    if(downloaded>=MAX_DOWNLOADS_PER_RUN)return false;
                    boolean isBootstrap=state.optBoolean("bootstrap");
                    String base=debuggable()?prefs.getString(DEBUG_GMAIL_URL,GMAIL_URL):GMAIL_URL;
                    boolean useSingle=!GMAIL_URL.equals(base);
                    List<String> batch=selectBatchEntries(pending,MAX_DOWNLOADS_PER_RUN-downloaded,GMAIL_BURST_UNITS);
                    if(batch.size()<=1 || useSingle){
                        String entry=pending.getString(0);
                        if(entry.startsWith(SINGLE_MESSAGE)){
                            // A new conversation's only message: messages.get costs 60 units, threads.get 120.
                            String messageId=entry.substring(SINGLE_MESSAGE.length());JSONObject message=null;
                            try{message=request("/messages/"+URLEncoder.encode(messageId,"UTF-8")+"?format=full",60);}
                            catch(HttpError error){if(error.status!=404)throw error;} // Gone already: the app's own sync settles it.
                            check();
                            if(message!=null){
                                JSONObject wrapped=singleMessageThread(message);
                                store.put(id,messageId,wrapped);
                                if(!isBootstrap){
                                    NotifiableMessage note=extractNotifiableMessage(wrapped,accountEmail);
                                    if(note!=null)arrivals.add(note);
                                }
                            }
                        }else{
                            JSONObject thread;
                            try{thread=request("/threads/"+URLEncoder.encode(entry,"UTF-8")+"?format=full",120);}
                            catch(HttpError error){if(error.status==404)thread=null;else throw error;}
                            check();store.put(id,entry,thread);
                            if(!isBootstrap && thread!=null){
                                NotifiableMessage note=extractNotifiableMessage(thread,accountEmail);
                                if(note!=null)arrivals.add(note);
                            }
                        }
                        pending.remove(0);downloaded++;save(key,state);continue;
                    }
                    int batchCost=0;
                    for(String entry:batch)batchCost+=entryCost(entry);
                    Map<String,BackgroundBackfillWorker.BatchPart> parts=requestBatch(batch,batchCost,false);
                    check();
                    List<String> retryEntries=new ArrayList<>();
                    boolean sawRateLimit=false;
                    boolean sawUnauthorized=false;
                    int firstErrorStatus=0;
                    int completed=0;
                    for(int i=0;i<batch.size();i++){
                        String entry=batch.get(i);
                        BackgroundBackfillWorker.BatchPart part=parts.get(String.valueOf(i));
                        if(part==null){
                            retryEntries.add(entry);
                            if(firstErrorStatus==0)firstErrorStatus=502;
                            continue;
                        }
                        if(isRateLimitStatus(part.status,part.body)){
                            sawRateLimit=true;
                            retryEntries.add(entry);
                            continue;
                        }
                        if(part.status==401){
                            sawUnauthorized=true;
                            retryEntries.add(entry);
                            continue;
                        }
                        if(part.status==404){
                            if(!entry.startsWith(SINGLE_MESSAGE)){
                                store.put(id,entry,null);
                            }
                            completed++;
                            continue;
                        }
                        if(part.status>=200 && part.status<300){
                            JSONObject json=new JSONObject(part.body);
                            if(entry.startsWith(SINGLE_MESSAGE)){
                                String messageId=entry.substring(SINGLE_MESSAGE.length());
                                JSONObject wrapped=singleMessageThread(json);
                                store.put(id,messageId,wrapped);
                                if(!isBootstrap){
                                    NotifiableMessage note=extractNotifiableMessage(wrapped,accountEmail);
                                    if(note!=null)arrivals.add(note);
                                }
                            }else{
                                store.put(id,entry,json);
                                if(!isBootstrap){
                                    NotifiableMessage note=extractNotifiableMessage(json,accountEmail);
                                    if(note!=null)arrivals.add(note);
                                }
                            }
                            completed++;
                            continue;
                        }
                        retryEntries.add(entry);
                        if(firstErrorStatus==0)firstErrorStatus=part.status;
                    }
                    JSONArray nextPending=new JSONArray();
                    for(String retryEntry:retryEntries)nextPending.put(retryEntry);
                    for(int i=batch.size();i<pending.length();i++)nextPending.put(pending.getString(i));
                    state.put("pending",nextPending);
                    downloaded+=completed;
                    save(key,state);
                    if(sawRateLimit){
                        prefs.edit().putLong("cooldown:"+currentAccount,System.currentTimeMillis()+60_000L).commit();
                        throw new HttpError(429);
                    }
                    if(sawUnauthorized){
                        if(refreshedBatchToken)throw new HttpError(401);
                        refreshedBatchToken=true;
                        Tasks.await(Identity.getAuthorizationClient(context).clearToken(ClearTokenRequest.builder().setToken(token).build()),20,TimeUnit.SECONDS);
                        authorize();
                        continue;
                    }
                    if(firstErrorStatus!=0)throw new HttpError(firstErrorStatus);
                    continue;
                }
                if(state.optBoolean("bootstrap")){state.put("bootstrap",false);save(key,state);}
                else if(state.optBoolean("pageLoaded")){
                    String next=state.optString("nextPageToken","");
                    if(next.isEmpty()){
                        state.put("cursor",state.getString("targetCursor"));state.remove("pageToken");state.remove("pageLoaded");state.remove("targetCursor");save(key,state);return true;
                    }
                    state.put("pageToken",next);state.remove("pageLoaded");save(key,state);
                }
                // Only new mail is downloaded here; label changes and deletions are applied by the app's own sync.
                String resource="/history?maxResults=100&historyTypes=messageAdded&startHistoryId="+URLEncoder.encode(state.getString("cursor"),"UTF-8");
                if(state.has("pageToken"))resource+="&pageToken="+URLEncoder.encode(state.getString("pageToken"),"UTF-8");
                JSONObject changes;
                try{changes=request(resource,2);}
                catch(HttpError error){
                    if(error.status==404){save(key,bootstrap(""));return false;} // Expired cursor: bootstrap newest mail on retry.
                    throw error;
                }
                state.put("pending",new JSONArray(downloadsFor(changes))).put("pageLoaded",true).put("targetCursor",changes.getString("historyId"))
                    .put("nextPageToken",changes.optString("nextPageToken",""));save(key,state);
            }
            return false;
        }finally{
            notifyNewMessages(id, accountEmail, arrivals, "gmail_api");
        }
    }
    private static final String BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    private static byte[] base64Decode(String input) {
        String s = input.trim();
        int len = s.length();
        int pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
        byte[] out = new byte[(len * 3) / 4 - pad];
        int outIdx = 0;
        int val = 0, bits = -8;
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            if (c == '=') break;
            int idx = BASE64_CHARS.indexOf(c);
            if (idx < 0) continue;
            val = (val << 6) | idx;
            bits += 6;
            if (bits >= 0) {
                if (outIdx < out.length) out[outIdx++] = (byte) ((val >>> bits) & 0xFF);
                bits -= 8;
            }
        }
        return out;
    }

    private static String base64Encode(byte[] data) {
        StringBuilder sb = new StringBuilder(((data.length + 2) / 3) * 4);
        for (int i = 0; i < data.length; i += 3) {
            int b0 = data[i] & 0xFF;
            int b1 = (i + 1 < data.length) ? (data[i + 1] & 0xFF) : 0;
            int b2 = (i + 2 < data.length) ? (data[i + 2] & 0xFF) : 0;
            sb.append(BASE64_CHARS.charAt((b0 >>> 2) & 0x3F));
            sb.append(BASE64_CHARS.charAt(((b0 << 4) | (b1 >>> 4)) & 0x3F));
            sb.append((i + 1 < data.length) ? BASE64_CHARS.charAt(((b1 << 2) | (b2 >>> 6)) & 0x3F) : '=');
            sb.append((i + 2 < data.length) ? BASE64_CHARS.charAt(b2 & 0x3F) : '=');
        }
        return sb.toString();
    }

    private byte[] loadDeviceKey() {
        return loadDeviceKey(context);
    }

    static byte[] loadDeviceKey(Context context) {
        File keyFile = new File(context.getFilesDir(), "suitemail.key");
        if (!keyFile.exists()) keyFile = new File(context.getFilesDir(), "velo.key");
        if (!keyFile.exists()) return null;
        try (FileInputStream fis = new FileInputStream(keyFile)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int n;
            while ((n = fis.read(buf)) != -1) out.write(buf, 0, n);
            return base64Decode(out.toString("UTF-8").trim());
        } catch (Exception e) {
            return null;
        }
    }

    static String decryptWithKey(String value, byte[] key) {
        if (value == null || value.isEmpty() || key == null || key.length == 0) return value;
        String[] parts = value.split(":", -1);
        if (parts.length != 2 || parts[0].length() != 16 || parts[1].isEmpty()) return value;
        try {
            byte[] iv = base64Decode(parts[0]);
            byte[] ciphertext = base64Decode(parts[1]);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return value;
        }
    }

    static String encryptWithKey(String plaintext, byte[] key) throws Exception {
        byte[] iv = new byte[12];
        new SecureRandom().nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        return base64Encode(iv) + ":" + base64Encode(ciphertext);
    }

    static NotifiableMessage extractImapNotifiableMessage(JSONObject msg, String accountEmail) {
        if (msg == null) return null;
        if (msg.optBoolean("is_read", false) || msg.optBoolean("is_draft", false)) return null;
        int uid = msg.optInt("uid", -1);
        String folder = msg.optString("folder", "INBOX");
        if (uid <= 0) return null;
        String fromAddr = msg.optString("from_address", "").trim().toLowerCase(Locale.US);
        if (accountEmail != null && !accountEmail.isEmpty() && fromAddr.equalsIgnoreCase(accountEmail.trim())) return null;
        String fromName = msg.optString("from_name", "").trim();
        if (fromName.isEmpty()) fromName = fromAddr.isEmpty() ? "New mail" : fromAddr;
        String subject = msg.optString("subject", "").trim();
        String snippet = msg.optString("snippet", "").replaceAll("\\s+", " ").trim();
        long ts = msg.optLong("date", -1L);
        if (ts > 0 && ts < 1_000_000_000_000L) ts *= 1000L;
        String id = "imap:" + folder + ":" + uid;
        String listUnsubscribe = msg.optString("list_unsubscribe", "").trim();
        String listUnsubscribePost = msg.optString("list_unsubscribe_post", "").trim();
        return new NotifiableMessage(id, id, fromName, fromAddr, subject.isEmpty() ? "(No subject)" : subject, snippet, ts, listUnsubscribe, listUnsubscribePost, () -> {
            String plain = msg.optString("body_text", "");
            return plain.trim().isEmpty() ? MailNotificationPreview.htmlBody(msg.optString("body_html", "")) : plain;
        });
    }

    static NotifiableMessage extractGraphNotifiableMessage(JSONObject msg, String accountEmail, String inboxFolderId) {
        if (msg == null) return null;
        if (msg.optBoolean("isRead", false) || msg.optBoolean("isDraft", false)) return null;
        String parentFolder = msg.optString("parentFolderId", "");
        if (inboxFolderId != null && !inboxFolderId.isEmpty() && !parentFolder.isEmpty() && !inboxFolderId.equals(parentFolder)) {
            return null;
        }
        String messageId = msg.optString("id", "");
        if (messageId.isEmpty()) return null;
        String threadId = msg.optString("conversationId", messageId);
        JSONObject from = msg.optJSONObject("from");
        String fromAddr = from == null ? "" : from.optString("address", "").trim().toLowerCase(Locale.US);
        if (accountEmail != null && !accountEmail.isEmpty() && fromAddr.equalsIgnoreCase(accountEmail.trim())) return null;
        String fromName = from == null ? "" : from.optString("name", "").trim();
        if (fromName.isEmpty()) fromName = fromAddr.isEmpty() ? "New mail" : fromAddr;
        String subject = msg.optString("subject", "").trim();
        String snippet = msg.optString("bodyPreview", "").replaceAll("\\s+", " ").trim();
        long ts = parseIsoTimestamp(msg.optString("receivedDateTime", ""));
        String listUnsubscribe = msg.optString("list_unsubscribe", msg.optString("listUnsubscribe", "")).trim();
        String listUnsubscribePost = msg.optString("list_unsubscribe_post", msg.optString("listUnsubscribePost", "")).trim();
        return new NotifiableMessage(messageId, threadId, fromName, fromAddr, subject.isEmpty() ? "(No subject)" : subject, snippet, ts, listUnsubscribe, listUnsubscribePost, () -> {
            String content = msg.optString("bodyContent", "");
            return "html".equalsIgnoreCase(msg.optString("bodyContentType")) ? MailNotificationPreview.htmlBody(content) : content;
        });
    }

    private static long parseIsoTimestamp(String iso) {
        if (iso == null || iso.isEmpty()) return -1L;
        String[] patterns = {"yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", "yyyy-MM-dd'T'HH:mm:ssXXX"};
        for (String pattern : patterns) {
            try {
                SimpleDateFormat fmt = new SimpleDateFormat(pattern, Locale.US);
                fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
                Date d = fmt.parse(iso);
                if (d != null) return d.getTime();
            } catch (Exception ignored) {}
        }
        return -1L;
    }

    static String mapImapSecurity(String security) {
        if (security == null) return "tls";
        String lower = security.toLowerCase(Locale.US);
        if ("starttls".equals(lower)) return "starttls";
        if ("none".equals(lower)) return "none";
        return "tls";
    }

    private String ensureOAuthToken(JSONObject account, byte[] deviceKey) throws Exception {
        return ensureOAuthToken(context, account, deviceKey);
    }

    static String ensureOAuthToken(Context context, JSONObject account, byte[] deviceKey) throws Exception {
        String accountId = AppDatabase.string(account, "id");
        String oauthProvider = AppDatabase.string(account, "oauth_provider");
        String rawAccess = AppDatabase.string(account, "access_token");
        String accessToken = decryptWithKey(rawAccess, deviceKey);
        if (oauthProvider == null || oauthProvider.isEmpty()) return accessToken == null ? "" : accessToken;
        long expiresAt = account.optLong("token_expires_at", 0L);
        long nowSec = System.currentTimeMillis() / 1000L;
        if (accessToken != null && !accessToken.isEmpty() && expiresAt - nowSec > 300L) {
            return accessToken;
        }
        String rawRefresh = AppDatabase.string(account, "refresh_token");
        String refreshToken = decryptWithKey(rawRefresh, deviceKey);
        String clientId = AppDatabase.string(account, "oauth_client_id");
        String clientSecret = decryptWithKey(AppDatabase.string(account, "oauth_client_secret"), deviceKey);
        String tenant = AppDatabase.string(account, "oauth_tenant");
        if (tenant == null || tenant.trim().isEmpty()) tenant = "organizations";
        if (refreshToken == null || refreshToken.isEmpty() || clientId == null || clientId.isEmpty()) {
            throw new Reconnect();
        }
        String tokenUrl;
        String scope = null;
        String resource = null;
        if ("microsoft_graph".equals(oauthProvider)) {
            tokenUrl = "https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/token";
            scope = "openid profile email offline_access User.Read Mail.ReadWrite Mail.Send";
        } else if ("microsoft_ews".equals(oauthProvider)) {
            tokenUrl = "https://login.microsoftonline.com/" + tenant + "/oauth2/token";
            resource = "https://outlook.office.com";
        } else if ("microsoft".equals(oauthProvider)) {
            tokenUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
            scope = "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid profile email";
        } else if ("google".equals(oauthProvider) || "gmail".equals(oauthProvider)) {
            tokenUrl = "https://oauth2.googleapis.com/token";
        } else if ("yahoo".equals(oauthProvider)) {
            tokenUrl = "https://api.login.yahoo.com/oauth2/get_token";
        } else {
            return accessToken == null ? "" : accessToken;
        }
        JSONObject args = new JSONObject()
            .put("token_url", tokenUrl)
            .put("refresh_token", refreshToken)
            .put("client_id", clientId);
        if (clientSecret != null && !clientSecret.isEmpty() && !"microsoft_ews".equals(oauthProvider)) {
            args.put("client_secret", clientSecret);
        }
        if (scope != null) args.put("scope", scope);
        if (resource != null) args.put("resource", resource);
        JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, "oauth_refresh_token", args));
        if (reply.has("error")) {
            String err = reply.optString("error", "");
            if (err.contains("invalid_grant") || err.contains("401") || err.contains("400")) throw new Reconnect();
            throw new IOException(err);
        }
        JSONObject tokens = reply.getJSONObject("value");
        String newAccess = tokens.getString("access_token");
        String newRefresh = tokens.optString("refresh_token", "");
        long newExpiresAt = nowSec + tokens.optLong("expires_in", 3600L);
        if (BackgroundMailScheduler.foreground) {
            android.util.Log.w("SuiteMailDb", "BackgroundMailWorker skipped OAuth token DB write in foreground");
            try { CrashReporter.recordBreadcrumb(context, "bg_fg_guard", "BackgroundMailWorker skipped OAuth token write"); } catch (Throwable ignored) {}
            return newAccess;
        }
        String storedAccess = deviceKey != null ? encryptWithKey(newAccess, deviceKey) : newAccess;
        String storedRefresh = newRefresh.isEmpty() ? rawRefresh
            : deviceKey != null ? encryptWithKey(newRefresh, deviceKey) : newRefresh;
        JSONArray affected = AppDatabase.transaction(context, new Object[]{
            "UPDATE accounts SET access_token=$1, refresh_token=$2, token_expires_at=$3, updated_at=$4 "
                + "WHERE id=$5 AND oauth_provider=$6 AND access_token IS $7 AND refresh_token IS $8",
            storedAccess, storedRefresh, newExpiresAt, nowSec, accountId, oauthProvider, rawAccess, rawRefresh
        });
        if (affected.optInt(0) != 1) throw new IOException("Mailbox credentials changed during token refresh");
        return newAccess;
    }

    private void syncImapAccount(JSONObject account, byte[] deviceKey) throws Exception {
        check();
        String id = AppDatabase.string(account, "id");
        String accountEmail = AppDatabase.string(account, "email");
        String host = AppDatabase.string(account, "imap_host");
        if (host == null || host.isEmpty()) return;
        String authMethod = "oauth2".equals(AppDatabase.string(account, "auth_method")) ? "oauth2" : "password";
        String password = "oauth2".equals(authMethod)
            ? ensureOAuthToken(account, deviceKey)
            : decryptWithKey(AppDatabase.string(account, "imap_password"), deviceKey);
        if (password == null) password = "";
        String username = AppDatabase.string(account, "imap_username");
        if (username == null || username.isEmpty()) username = accountEmail;
        JSONObject config = new JSONObject()
            .put("host", host)
            .put("port", account.optInt("imap_port", 993))
            .put("security", mapImapSecurity(AppDatabase.string(account, "imap_security")))
            .put("username", username)
            .put("password", password)
            .put("auth_method", authMethod)
            .put("accept_invalid_certs", account.optInt("accept_invalid_certs", 0) != 0);

        String inboxFolder = "INBOX";
        JSONArray labelRows = AppDatabase.select(context,
            "SELECT imap_folder_path FROM labels WHERE account_id=$1 AND id='INBOX' LIMIT 1", id);
        if (labelRows.length() > 0) {
            String path = AppDatabase.string(labelRows.getJSONObject(0), "imap_folder_path");
            if (path != null && !path.isEmpty()) inboxFolder = path;
        }
        JSONArray syncRows = AppDatabase.select(context,
            "SELECT folder_path, uidvalidity, last_uid FROM folder_sync_state WHERE account_id=$1 AND lower(folder_path)=lower($2) LIMIT 1",
            id, inboxFolder);
        if (syncRows.length() == 0) return; // Wait for initial foreground sync to establish baseline.
        JSONObject stateRow = syncRows.getJSONObject(0);
        String folderPath = AppDatabase.string(stateRow, "folder_path");
        long dbLastUid = stateRow.optLong("last_uid", 0L);
        long dbUidValidity = stateRow.optLong("uidvalidity", 0L);
        String uidKey = "imap_last_uid:" + id + ":" + folderPath;
        String validityKey = "imap_uidvalidity:" + id + ":" + folderPath;
        long savedValidity = prefs.getLong(validityKey, 0L);
        long lastUid = (savedValidity == dbUidValidity && dbUidValidity != 0L)
            ? Math.max(dbLastUid, prefs.getLong(uidKey, 0L))
            : dbLastUid;

        JSONObject deltaArgs = new JSONObject()
            .put("config", config)
            .put("folders", new JSONArray().put(new JSONObject()
                .put("folder", folderPath)
                .put("last_uid", lastUid)
                .put("uidvalidity", dbUidValidity)));
        JSONObject deltaReply = new JSONObject(SuiteMailPlugin.coreCall(context, "imap_delta_check", deltaArgs));
        if (deltaReply.has("error")) {
            String err = deltaReply.optString("error", "");
            if (err.toLowerCase(Locale.US).contains("auth") || err.toLowerCase(Locale.US).contains("login")) throw new Reconnect();
            throw new IOException(err);
        }
        JSONArray results = deltaReply.optJSONArray("value");
        if (results == null || results.length() == 0) return;
        JSONObject delta = results.getJSONObject(0);
        JSONArray newUids = delta.optJSONArray("new_uids");
        if (newUids == null || newUids.length() == 0) return;
        JSONArray fetchUids = new JSONArray();
        int start = Math.max(0, newUids.length() - 15);
        long maxUid = lastUid;
        for (int i = start; i < newUids.length(); i++) {
            long uid = newUids.getLong(i);
            fetchUids.put(uid);
            if (uid > maxUid) maxUid = uid;
        }
        check();
        JSONObject fetchArgs = new JSONObject()
            .put("config", config)
            .put("folder", folderPath)
            .put("uids", fetchUids);
        JSONObject fetchReply = new JSONObject(SuiteMailPlugin.coreCall(context, "imap_fetch_messages", fetchArgs));
        if (fetchReply.has("error")) throw new IOException(fetchReply.optString("error", "IMAP fetch failed"));
        JSONArray messages = fetchReply.optJSONArray("value");
        List<NotifiableMessage> arrivals = new ArrayList<>();
        if (messages != null) {
            for (int i = 0; i < messages.length(); i++) {
                NotifiableMessage note = extractImapNotifiableMessage(messages.optJSONObject(i), accountEmail);
                if (note != null) arrivals.add(note);
            }
        }
        notifyNewMessages(id, accountEmail, arrivals, "imap");
        prefs.edit().putLong(uidKey, maxUid).putLong(validityKey, delta.optLong("uidvalidity", dbUidValidity)).commit();
    }

    private void syncGraphOrEwsAccount(JSONObject account, String provider, byte[] deviceKey) throws Exception {
        check();
        String id = AppDatabase.string(account, "id");
        String accountEmail = AppDatabase.string(account, "email");
        String dbCursor = AppDatabase.string(account, "history_id");
        if (dbCursor == null || dbCursor.isEmpty()) return; // Wait for initial foreground sync.
        String accessToken = ensureOAuthToken(account, deviceKey);
        if (accessToken == null || accessToken.isEmpty()) throw new Reconnect();

        String inboxFolderId = null;
        JSONArray labelRows = AppDatabase.select(context,
            "SELECT imap_folder_path FROM labels WHERE account_id=$1 AND id='INBOX' LIMIT 1", id);
        if (labelRows.length() > 0) inboxFolderId = AppDatabase.string(labelRows.getJSONObject(0), "imap_folder_path");

        String cursorKey = provider + "_cursor:" + id;
        String baseKey = provider + "_base:" + id;
        String cursor = dbCursor.equals(prefs.getString(baseKey, ""))
            ? prefs.getString(cursorKey, dbCursor)
            : dbCursor;

        List<NotifiableMessage> arrivals = new ArrayList<>();
        for (int page = 0; page < 2; page++) {
            check();
            JSONObject args = new JSONObject().put("token", accessToken).put("limit", 25);
            String cmd;
            if ("msgraph".equals(provider)) {
                cmd = "msgraph_sync_page";
                args.put("link", cursor);
            } else {
                cmd = "ews_sync_page";
                args.put("anchor", accountEmail);
                args.put("checkpoint", cursor);
            }
            JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, cmd, args));
            if (reply.has("error")) {
                String err = reply.optString("error", "");
                if (err.contains("401") || err.contains("403") || err.toLowerCase(Locale.US).contains("unauthorized")) throw new Reconnect();
                throw new IOException(err);
            }
            JSONObject value = reply.getJSONObject("value");
            JSONArray messages = value.optJSONArray("messages");
            if (messages != null) {
                for (int i = 0; i < messages.length(); i++) {
                    NotifiableMessage note = extractGraphNotifiableMessage(messages.optJSONObject(i), accountEmail, inboxFolderId);
                    if (note != null) arrivals.add(note);
                }
            }
            if ("msgraph".equals(provider)) {
                String deltaLink = value.optString("deltaLink", "");
                String nextLink = value.optString("nextLink", "");
                if (!deltaLink.isEmpty()) {
                    cursor = deltaLink;
                    break;
                }
                if (nextLink.isEmpty()) break;
                cursor = nextLink;
            } else {
                String nextCheckpoint = value.optString("checkpoint", "");
                if (!nextCheckpoint.isEmpty()) cursor = nextCheckpoint;
                if (value.optBoolean("caughtUp", true)) break;
            }
        }
        notifyNewMessages(id, accountEmail, arrivals, provider);
        prefs.edit().putString(baseKey, dbCursor).putString(cursorKey, cursor).commit();
    }

    @NonNull @Override public Result doWork(){
        if(!BackgroundMailScheduler.enabled(context) || BackgroundMailScheduler.foreground)return Result.success();
        deadline = android.os.SystemClock.elapsedRealtime() + TimeUnit.MINUTES.toMillis(2);
        if (!pushOnly) prefs.edit().putLong("last_attempt",System.currentTimeMillis()).commit();
        boolean retry=false;String failure="";
        File file=new File(context.getFilesDir(),"suitemail.db");
        if(!file.exists())return Result.success();
        try{
            // Through the app's own Rust connection (initialized here if WorkManager cold-started the process).
            JSONArray accounts=AppDatabase.select(context,
                "SELECT id,email,history_id,provider,imap_host,imap_port,imap_security,imap_username,imap_password,"
                + "auth_method,oauth_provider,oauth_client_id,oauth_client_secret,oauth_tenant,access_token,refresh_token,"
                + "token_expires_at,accept_invalid_certs,(SELECT value FROM settings WHERE key=$1 || accounts.id) AS push_registration FROM accounts "
                + (pushOnly ? "WHERE is_active=1 AND provider='gmail_api' AND push_registration IS NOT NULL ORDER BY id"
                    : "WHERE is_active=1 AND provider IN ('gmail_api','imap','msgraph','ews') ORDER BY id"), GmailPushRegistration.SETTINGS_PREFIX);
            byte[] deviceKey = pushOnly ? null : loadDeviceKey();
            if (accounts.length() == 0) return Result.success();
            String offsetKey = pushOnly ? "push_account_offset" : "account_offset";
            int offset = prefs.getInt(offsetKey, 0) % accounts.length();
            for(int i=0;i<accounts.length();i++){
                int position = (offset + i) % accounts.length();
                JSONObject account=accounts.getJSONObject(position);
                String provider = AppDatabase.string(account, "provider");
                try{
                    check();
                    prefs.edit().putInt(offsetKey, (position + 1) % accounts.length()).apply();
                    if("gmail_api".equals(provider)){
                        if(!syncAccount(AppDatabase.string(account,"id"),AppDatabase.string(account,"email"),AppDatabase.string(account,"history_id"),
                            AppDatabase.string(account,"push_registration")))retry=true;
                    } else if("imap".equals(provider)){
                        syncImapAccount(account, deviceKey);
                    } else if("msgraph".equals(provider) || "ews".equals(provider)){
                        syncGraphOrEwsAccount(account, provider, deviceKey);
                    }
                }
                catch(BudgetExpired e){return Result.retry();}
                catch(Paused e){return Result.success();}
                catch(Reconnect e){failure="reconnect";}
                catch(Exception e){
                    Throwable cause=e.getCause();
                    ApiException api=e instanceof ApiException?(ApiException)e:cause instanceof ApiException?(ApiException)cause:null;
                    int code=api==null?-1:api.getStatusCode();
                    if(code==4 || code==10 || code==16 || code==12500 || code==12501 || (e instanceof HttpError && (((HttpError)e).status==401 || ((HttpError)e).status==403)))failure="reconnect";
                    else {failure="network";retry=true;}
                }
            }
            if (!pushOnly) prefs.edit().putString("last_error",failure).putLong("last_success",failure.isEmpty()?System.currentTimeMillis():prefs.getLong("last_success",0)).commit();
            return retry?Result.retry():Result.success();
        }catch(Exception e){if (!pushOnly) prefs.edit().putString("last_error","storage").commit();return Result.retry();}
    }
}
