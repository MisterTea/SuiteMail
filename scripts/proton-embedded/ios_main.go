// SPDX-License-Identifier: GPL-3.0-or-later
//go:build ios

//go:debug rsa1024min=0

package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"encoding/json"
	"fmt"
	"os"
	"unsafe"
)

func logInfo(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[SuiteMailProton] "+format+"\n", args...)
}

//export suitemail_proton_ios_call
func suitemail_proton_ios_call(data *C.char, size C.int) (result *C.char) {
	defer func() {
		if fault := recover(); fault != nil {
			encoded, _ := json.Marshal(map[string]string{"error": "Proton Bridge failed"})
			result = C.CString(string(encoded))
		}
	}()
	var r request
	input := C.GoBytes(unsafe.Pointer(data), size)
	defer clear(input)
	if err := json.Unmarshal(input, &r); err != nil {
		return C.CString(`{"error":"Invalid Proton Bridge request"}`)
	}
	value, err := dispatch(r, os.Stderr)
	response := map[string]any{"value": value}
	if err != nil {
		response = map[string]any{"error": err.Error()}
	}
	encoded, err := json.Marshal(response)
	if err != nil {
		return C.CString(`{"error":"Could not encode Proton Bridge response"}`)
	}
	return C.CString(string(encoded))
}

//export suitemail_proton_ios_free
func suitemail_proton_ios_free(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}

func main() {}
