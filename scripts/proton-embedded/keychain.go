// SPDX-License-Identifier: GPL-3.0-or-later

package keychain

// SuiteMail supplies the vault key directly from the host OS secure storage
// (Electron safeStorage, iOS Keychain, or Android Keystore).
func listHelpers() (Helpers, string) {
	return make(Helpers), ""
}
