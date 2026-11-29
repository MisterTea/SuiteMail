import Foundation
import FoundationModels

private struct Request: Decodable {
    let command: String
    let systemPrompt: String?
    let prompt: String?
    let maxTokens: Int?
    let responseFormat: String?
}

private struct ModelStatus: Encodable {
    let available: Bool
    let message: String?
}

private struct Response: Encodable {
    var status: ModelStatus?
    var value: String?
    var error: String?
}

@Generable
private struct QuickReplies {
    @Guide(.count(3))
    var replies: [String]
}

@Generable
private enum FilterToolCall {
    case search_emails(SearchParameters)
    case get_thread(ThreadParameters)
    case list_labels
    case suggest_filter(FilterParameters)
    case cannot_create_filter(StopParameters)

    func json() throws -> String {
        switch self {
        case .search_emails(let arguments): return try encodeTool("search_emails", arguments)
        case .get_thread(let arguments): return try encodeTool("get_thread", arguments)
        case .list_labels: return try encodeTool("list_labels", [String: String]())
        case .suggest_filter(let arguments): return try encodeTool("suggest_filter", arguments)
        case .cannot_create_filter(let arguments): return try encodeTool("cannot_create_filter", arguments)
        }
    }
}

@Generable
private struct FilterReview: Encodable {
    @Guide(description: "Compare the draft actions and matching emails with the request. Identify any unintended action or unintended match.")
    var reason: String
    @Guide(description: "True only when the draft uses the requested actions and every sample belongs in the rule.")
    var matchesRequest: Bool
}

private struct ToolInvocation<Parameters: Encodable>: Encodable {
    let tool: String
    let parameters: Parameters
}

private func encodeTool<Parameters: Encodable>(_ tool: String, _ parameters: Parameters) throws -> String {
    String(decoding: try JSONEncoder().encode(ToolInvocation(tool: tool, parameters: parameters)), as: UTF8.self)
}

@Generable
private struct SearchParameters: Encodable {
    var query: String?
    var from: String?
    var to: String?
    var subject: String?
    var after: String?
    var before: String?
}

@Generable
private struct ThreadParameters: Encodable {
    var thread_id: String
}

@Generable
private struct FilterParameters: Encodable {
    var name: String
    var newFolder: String?
    var criteria: FilterCriteria
    var actions: FilterActions
    var explanation: String?
}

@Generable
private struct StopParameters: Encodable {
    var reason: String
}

@Generable
private struct FilterCriteria: Encodable {
    var from: String?
    var to: String?
    var subject: String?
    var body: String?
    var hasAttachment: Bool?
}

@Generable
private struct FilterActions: Encodable {
    var applyLabel: String?
    var archive: Bool?
    var star: Bool?
    var markRead: Bool?
    var trash: Bool?
}

@main
struct AppleModel {
    static func main() async throws {
        let response: Response
        if let request = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()) {
            response = await handle(request)
        } else {
            response = Response(error: "Invalid Apple Intelligence request.")
        }
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(response))
    }

    private static func handle(_ request: Request) async -> Response {
        let model = SystemLanguageModel.default
        let message: String?
        switch model.availability {
        case .available:
            message = nil
        case .unavailable(.deviceNotEligible):
            message = "This Mac does not support Apple Intelligence."
        case .unavailable(.appleIntelligenceNotEnabled):
            message = "Turn on Apple Intelligence in System Settings."
        case .unavailable(.modelNotReady):
            message = "Apple Intelligence is getting ready. Try again shortly."
        case .unavailable:
            message = "Apple Intelligence is unavailable."
        }

        if request.command == "apple_model_status" {
            return Response(status: ModelStatus(available: message == nil, message: message))
        }
        guard request.command == "apple_model_generate",
              let instructions = request.systemPrompt, let prompt = request.prompt, !prompt.isEmpty else {
            return Response(error: "A prompt and instructions are required.")
        }
        if let message {
            return Response(error: message)
        }

        do {
            let session = LanguageModelSession(model: model, instructions: instructions)
            let maximumResponseTokens = max(1, min(request.maxTokens ?? 1024, 2048))
            #if compiler(>=6.4)
            let options = GenerationOptions(samplingMode: .greedy, maximumResponseTokens: maximumResponseTokens)
            #else
            let options = GenerationOptions(sampling: .greedy, maximumResponseTokens: maximumResponseTokens)
            #endif
            if request.responseFormat == "string-array" {
                let response = try await session.respond(to: prompt, generating: QuickReplies.self, options: options)
                return Response(value: String(decoding: try JSONEncoder().encode(response.content.replies), as: UTF8.self))
            }
            if request.responseFormat == "filter-tool" {
                let response = try await session.respond(to: prompt, generating: FilterToolCall.self, options: options)
                return Response(value: try response.content.json())
            }
            if request.responseFormat == "filter-proposal" {
                let response = try await session.respond(to: prompt, generating: FilterParameters.self, options: options)
                return Response(value: try encodeTool("suggest_filter", response.content))
            }
            if request.responseFormat == "filter-review" {
                let response = try await session.respond(to: prompt, generating: FilterReview.self, options: options)
                return Response(value: try encodeTool("confirm_filter", response.content))
            }
            let response = try await session.respond(to: prompt, options: options)
            return Response(value: response.content)
        } catch LanguageModelSession.GenerationError.exceededContextWindowSize {
            return Response(error: "This request is too long for the on-device model. Try a shorter selection.")
        } catch LanguageModelSession.GenerationError.guardrailViolation, LanguageModelSession.GenerationError.refusal {
            return Response(error: "Apple Intelligence could not generate a response for this content.")
        } catch {
            return Response(error: "Apple Intelligence could not finish this request. Try again shortly.")
        }
    }
}
