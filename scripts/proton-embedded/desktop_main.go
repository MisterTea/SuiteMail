// SPDX-License-Identifier: GPL-3.0-or-later
//go:build !ios

//go:debug rsa1024min=0

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"
)

func logInfo(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[SuiteMailProton] "+format+"\n", args...)
}

type desktopResponse struct {
	ID    string `json:"id,omitempty"`
	Value any    `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

func handleLine(line []byte) (resp desktopResponse, shouldExit bool) {
	defer func() {
		if fault := recover(); fault != nil {
			resp = desktopResponse{Error: "Proton Bridge failed"}
		}
	}()
	var r request
	if err := json.Unmarshal(line, &r); err != nil {
		return desktopResponse{Error: "Invalid Proton Bridge request"}, false
	}
	value, err := dispatch(r, os.Stderr)
	if err != nil {
		return desktopResponse{ID: r.ID, Error: err.Error()}, false
	}
	return desktopResponse{ID: r.ID, Value: value}, r.Command == "stop"
}

func main() {
	scanner := bufio.NewScanner(os.Stdin)
	// Allow generous request sizes (vault key + credentials).
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(os.Stdout)

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		resp, shouldExit := handleLine(line)
		if err := enc.Encode(resp); err != nil {
			break
		}
		if shouldExit {
			break
		}
	}

	// Cleanly shut down Bridge if stdin closes (e.g. parent Electron exited).
	state.Lock()
	if state.engine != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		state.engine.Close(ctx)
		cancel()
		state.engine = nil
	}
	state.Unlock()
}
