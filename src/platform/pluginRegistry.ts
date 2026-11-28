import { registerPlugin } from "@capacitor/core";

const registered = new Map<string, unknown>();

/**
 * Register a Capacitor plugin by name once and share the proxy. Capacitor logs
 * `Capacitor plugin "X" already registered. Cannot register plugins twice.` on a second registerPlugin call for the
 * same name, so every module that talks to a plugin gets it from here instead of registering it itself.
 */
export function registerPluginOnce<T>(name: string): T {
  if (!registered.has(name)) registered.set(name, registerPlugin<T>(name));
  return registered.get(name) as T;
}
