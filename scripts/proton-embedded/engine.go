// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http/cookiejar"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/ProtonMail/gluon/async"
	"github.com/ProtonMail/gluon/imap"
	"github.com/ProtonMail/go-proton-api"
	"github.com/ProtonMail/proton-bridge/v3/internal/bridge"
	"github.com/ProtonMail/proton-bridge/v3/internal/constants"
	"github.com/ProtonMail/proton-bridge/v3/internal/cookies"
	"github.com/ProtonMail/proton-bridge/v3/internal/dialer"
	"github.com/ProtonMail/proton-bridge/v3/internal/events"
	"github.com/ProtonMail/proton-bridge/v3/internal/locations"
	"github.com/ProtonMail/proton-bridge/v3/internal/sentry"
	"github.com/ProtonMail/proton-bridge/v3/internal/services/observability"
	"github.com/ProtonMail/proton-bridge/v3/internal/useragent"
	"github.com/ProtonMail/proton-bridge/v3/internal/vault"
	"github.com/ProtonMail/proton-bridge/v3/pkg/keychain"
	"github.com/sirupsen/logrus"
)

type privateLocations string

func (p privateLocations) UserConfig() string { return filepath.Join(string(p), "config") }
func (p privateLocations) UserData() string   { return filepath.Join(string(p), "data") }
func (p privateLocations) UserCache() string  { return filepath.Join(string(p), "cache") }

type request struct {
	ID              string `json:"id,omitempty"`
	Command         string `json:"command"`
	Directory       string `json:"directory,omitempty"`
	Key             string `json:"key,omitempty"`
	Email           string `json:"email,omitempty"`
	ExpectedEmail   string `json:"expectedEmail,omitempty"`
	Password        string `json:"password,omitempty"`
	TOTP            string `json:"totp,omitempty"`
	MailboxPassword string `json:"mailboxPassword,omitempty"`
}

type userSyncState struct {
	syncing  bool
	progress float64
	finished bool
	failed   bool
}

type engine struct {
	*bridge.Bridge
	certificate string
	loaded      chan struct{}
	syncMu      sync.Mutex
	syncStates  map[string]userSyncState
}

var state struct {
	sync.Mutex
	*engine
}

func startEngine(directory string, vaultKey []byte, logOut io.Writer, mobileLimits bool) (*engine, error) {
	if logOut != nil {
		logrus.SetOutput(logOut)
	}
	logrus.SetLevel(logrus.WarnLevel)
	if mobileLimits {
		debug.SetMemoryLimit(192 * 1024 * 1024)
	}
	if !filepath.IsAbs(directory) || len(vaultKey) != 32 {
		return nil, errors.New("invalid Proton vault location or key")
	}
	version, err := semver.NewVersion(constants.Version)
	if err != nil {
		return nil, err
	}
	paths := locations.New(privateLocations(directory), constants.ConfigName)
	settings, err := paths.ProvideSettingsPath()
	if err != nil {
		return nil, err
	}
	cache, err := paths.ProvideGluonCachePath()
	if err != nil {
		return nil, err
	}
	panicHandler := async.NoopPanicHandler{}
	v, corrupt, err := vault.New(settings, cache, vaultKey, panicHandler)
	if err != nil {
		return nil, err
	}
	if corrupt != nil {
		return nil, errors.New("the Proton Bridge vault could not be unlocked")
	}
	if err = v.SetTelemetryDisabled(true); err != nil {
		return nil, err
	}
	if err = v.SetIMAPPort(0); err != nil {
		return nil, err
	}
	if err = v.SetSMTPPort(0); err != nil {
		return nil, err
	}
	if err = v.SetIMAPSSL(true); err != nil {
		return nil, err
	}
	if err = v.SetSMTPSSL(true); err != nil {
		return nil, err
	}
	if mobileLimits {
		if err = v.SetMaxSyncMemory(128 * 1024 * 1024); err != nil {
			return nil, err
		}
	}

	certificate, err := configureLocalTLS(v)
	if err != nil {
		return nil, err
	}

	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	persistentJar, err := cookies.NewCookieJar(jar, v)
	if err != nil {
		return nil, err
	}
	identifier := useragent.New()
	pinnedDialer := dialer.NewPinningTLSDialer(
		dialer.NewBasicTLSDialer(constants.APIHost),
		dialer.NewTLSReporter(constants.APIHost, constants.AppVersion(version.Original()), identifier, dialer.TrustedAPIPins),
		dialer.NewTLSPinChecker(dialer.TrustedAPIPins),
	)
	proxy := dialer.NewProxyTLSDialer(pinnedDialer, constants.APIHost, panicHandler)
	transport := dialer.CreateTransportWithDialer(proxy)
	var result *engine
	err = observability.WithObservability(paths, func(observabilityService *observability.Service) error {
		b, eventCh, err := bridge.New(paths, v, nil, nil, version, keychain.NewList(), observabilityService,
			constants.APIHost, persistentJar, identifier, pinnedDialer, transport,
			proxy, panicHandler, sentry.NewReporter(constants.FullAppName, identifier), imap.DefaultEpochUIDValidityGenerator(),
			nil, false, false, false)
		if err != nil {
			return err
		}
		if b.GetIMAPPort() == 0 || b.GetSMTPPort() == 0 {
			b.Close(context.Background())
			return errors.New("the local Proton mail listeners could not start")
		}
		result = &engine{
			Bridge:      b,
			certificate: certificate,
			loaded:      make(chan struct{}),
			syncStates:  make(map[string]userSyncState),
		}
		go func() {
			for event := range eventCh {
				switch ev := event.(type) {
				case events.AllUsersLoaded:
					select {
					case <-result.loaded:
					default:
						close(result.loaded)
					}
				case events.SyncStarted:
					result.syncMu.Lock()
					result.syncStates[ev.UserID] = userSyncState{syncing: true, progress: 0}
					result.syncMu.Unlock()
				case events.SyncProgress:
					result.syncMu.Lock()
					st := result.syncStates[ev.UserID]
					st.syncing = true
					st.progress = ev.Progress
					result.syncStates[ev.UserID] = st
					result.syncMu.Unlock()
				case events.SyncFinished:
					result.syncMu.Lock()
					result.syncStates[ev.UserID] = userSyncState{syncing: false, progress: 1, finished: true}
					result.syncMu.Unlock()
				case events.SyncFailed:
					result.syncMu.Lock()
					st := result.syncStates[ev.UserID]
					st.syncing = false
					st.failed = true
					result.syncStates[ev.UserID] = st
					result.syncMu.Unlock()
				case events.UserBadEvent:
					logInfo("UserBadEvent for %s (%v); triggering automatic resync", ev.UserID, ev.Error)
					go func(uid string) {
						_ = b.SendBadEventUserFeedback(context.Background(), uid, true)
					}(ev.UserID)
				}
			}
		}()
		return nil
	})
	return result, err
}

func (e *engine) login(ctx context.Context, r request) (bridge.UserInfo, error) {
	if info, err := e.QueryUserInfo(r.Email); err == nil && len(info.Addresses) != 0 {
		if r.ExpectedEmail != "" && !slices.ContainsFunc(info.Addresses, func(email string) bool {
			return strings.EqualFold(email, r.ExpectedEmail)
		}) {
			return bridge.UserInfo{}, fmt.Errorf("sign in to the Proton account for %s", r.ExpectedEmail)
		}
		return info, nil
	}
	if r.Email == "" || r.Password == "" || r.Email == "crash@bandicoot" {
		return bridge.UserInfo{}, errors.New("enter your Proton email or username and password")
	}
	password := []byte(r.Password)
	defer clear(password)
	client, auth, err := e.LoginAuth(ctx, r.Email, password, nil)
	if err != nil {
		return bridge.UserInfo{}, err
	}

	handedOff := false
	defer func() {
		if !handedOff {
			cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = client.AuthDelete(cleanup)
		}
	}()
	if auth.TwoFA.Enabled&proton.HasTOTP != 0 {
		if r.TOTP == "" {
			return bridge.UserInfo{}, errors.New("enter your Proton authenticator code")
		}
		if err := client.Auth2FA(ctx, proton.Auth2FAReq{TwoFactorCode: r.TOTP}); err != nil {
			return bridge.UserInfo{}, errors.New("Proton did not accept the authenticator code")
		}
	} else if auth.TwoFA.Enabled != 0 {
		return bridge.UserInfo{}, errors.New("this build supports authenticator codes for Proton two-factor sign-in")
	}
	if r.ExpectedEmail != "" {
		addresses, err := client.GetAddresses(ctx)
		if err != nil {
			return bridge.UserInfo{}, fmt.Errorf("could not verify the Proton mailbox address: %w", err)
		}
		if !slices.ContainsFunc(addresses, func(address proton.Address) bool {
			return strings.EqualFold(address.Email, r.ExpectedEmail) &&
				address.Status == proton.AddressStatusEnabled &&
				(address.IsBYOEAddress() || address.Type != proton.AddressTypeExternal)
		}) {
			return bridge.UserInfo{}, fmt.Errorf("sign in to the Proton account for %s", r.ExpectedEmail)
		}
	}
	if auth.PasswordMode == proton.TwoPasswordMode {
		if r.MailboxPassword == "" {
			return bridge.UserInfo{}, errors.New("enter your separate Proton mailbox password")
		}
		password = []byte(r.MailboxPassword)
		defer clear(password)
	}
	id, err := e.LoginUser(context.Background(), client, auth, password, nil)
	if err != nil {
		return bridge.UserInfo{}, err
	}
	handedOff = true
	e.syncMu.Lock()
	if st, exists := e.syncStates[id]; !exists || (!st.finished && !st.failed) {
		e.syncStates[id] = userSyncState{syncing: true, progress: st.progress}
	}
	e.syncMu.Unlock()
	return e.GetUserInfo(id)
}

func dispatch(r request, logOut io.Writer) (any, error) {
	state.Lock()
	defer state.Unlock()
	if r.Command == "start" {
		if state.engine == nil {
			key, err := base64.StdEncoding.DecodeString(r.Key)
			if err != nil {
				return nil, errors.New("could not read the Proton vault key")
			}
			defer clear(key)
			mobileLimits := runtime.GOOS == "ios" || runtime.GOOS == "android"
			state.engine, err = startEngine(r.Directory, key, logOut, mobileLimits)
			if err != nil {
				return nil, fmt.Errorf("could not start Proton Bridge: %w", err)
			}
		}
		return true, nil
	}
	if r.Command == "stop" {
		if state.engine != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			state.engine.Close(ctx)
			state.engine = nil
		}
		return true, nil
	}
	if state.engine == nil {
		return nil, errors.New("Proton Bridge has not started")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	e := state.engine
	switch r.Command {
	case "status":
		syncing := false
		progress := 0.0
		finished := false
		if r.Email != "" {
			if info, err := e.QueryUserInfo(r.Email); err == nil {
				e.syncMu.Lock()
				if st, ok := e.syncStates[info.UserID]; ok {
					syncing = st.syncing
					progress = st.progress
					finished = st.finished
				}
				e.syncMu.Unlock()
			}
		} else {
			e.syncMu.Lock()
			for _, st := range e.syncStates {
				if st.syncing {
					syncing = true
					if st.progress > progress {
						progress = st.progress
					}
				}
			}
			e.syncMu.Unlock()
		}
		return map[string]any{
			"imapPort":     e.GetIMAPPort(),
			"smtpPort":     e.GetSMTPPort(),
			"syncing":      syncing,
			"syncProgress": progress,
			"syncFinished": finished,
		}, nil
	case "login":
		info, err := e.login(ctx, r)
		if err != nil {
			return nil, err
		}
		if len(info.Addresses) == 0 {
			return nil, errors.New("Proton returned no mail address")
		}
		if r.ExpectedEmail != "" {
			return map[string]string{"email": r.ExpectedEmail}, nil
		}
		return map[string]string{"email": info.Addresses[0]}, nil
	case "connection":
		select {
		case <-e.loaded:
		case <-ctx.Done():
			return nil, errors.New("Proton Bridge is still restoring accounts. Try again when online.")
		}
		info, err := e.QueryUserInfo(r.Email)
		if err != nil || len(info.BridgePass) == 0 {
			return nil, errors.New("sign in to your Proton account again from Mailbox settings")
		}
		return map[string]any{
			"password":    string(info.BridgePass),
			"imapPort":    e.GetIMAPPort(),
			"smtpPort":    e.GetSMTPPort(),
			"certificate": e.certificate,
		}, nil
	case "repair":
		select {
		case <-e.loaded:
		case <-ctx.Done():
			return nil, errors.New("Proton Bridge is still restoring accounts. Try again when online.")
		}
		e.Repair()
		return true, nil
	case "remove":
		for _, id := range e.GetUserIDs() {
			info, err := e.GetUserInfo(id)
			if err != nil {
				return nil, err
			}
			if len(info.Addresses) != 0 && strings.EqualFold(info.Addresses[0], r.Email) {
				return true, e.DeleteUser(ctx, id)
			}
		}
		return true, nil
	default:
		return nil, errors.New("unknown Proton Bridge command")
	}
}
