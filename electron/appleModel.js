import { execFile } from 'node:child_process';

export async function invokeAppleModel(executable, command, args) {
  const status = command === 'apple_model_status';
  if (!executable) {
    const message = 'Apple Intelligence requires an Apple Silicon Mac running macOS 26 or later.';
    if (status) return { available: false, message };
    throw new Error(message);
  }

  const input = JSON.stringify(status ? { command } : {
    command,
    systemPrompt: args.systemPrompt,
    prompt: args.prompt,
    maxTokens: args.maxTokens,
    responseFormat: args.responseFormat,
  });
  if (Buffer.byteLength(input) > 1024 ** 2) throw new Error('This request is too long for the on-device model.');

  const result = await new Promise((resolve, reject) => {
    const child = execFile(executable, { timeout: status ? 5_000 : 120_000, maxBuffer: 1024 ** 2 }, (error, stdout) => {
      if (error) {
        const message = error.killed ? 'Apple Intelligence timed out.' : 'The Apple Intelligence helper is unavailable.';
        if (status) resolve({ status: { available: false, message } });
        else reject(new Error(message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('The Apple Intelligence helper returned an invalid response.'));
      }
    });
    child.stdin.on('error', () => {}); // The process can exit before reading its input.
    child.stdin.end(input);
  });
  if (result.error) throw new Error(result.error);
  return status ? result.status : result.value;
}
