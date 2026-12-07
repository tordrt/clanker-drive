package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeviceAuthFlowAndNoRedirect(t *testing.T) {
	t.Setenv("CLANKER_DRIVE_ALLOW_INSECURE_HTTP", "1")

	var pollCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/device/code":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(DeviceAuthResponse{
				DeviceCode:              "dev_code_123",
				UserCode:                "ABCD-EFGH",
				VerificationURI:         "https://app.clankerdrive.com/device",
				VerificationURIComplete: "https://app.clankerdrive.com/device?user_code=ABCD-EFGH",
				ExpiresIn:               600,
				Interval:                5,
			})
		case "/oauth/device/token":
			pollCalls++
			w.Header().Set("Content-Type", "application/json")
			switch pollCalls {
			case 1:
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"authorization_pending"}`))
			case 2:
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":"slow_down"}`))
			default:
				_ = json.NewEncoder(w).Encode(DeviceTokenResponse{
					AccessToken: "cd_tok_secret",
					TokenType:   "Bearer",
					DriveID:     "drv_1",
					DriveURL:    "https://api.clankerdrive.com/d/drv_1",
					UserEmail:   "dev@example.com",
				})
			}
		case "/redirect/oauth/device/code", "/redirect/oauth/device/token":
			http.Redirect(w, r, "https://evil.example/steal", http.StatusTemporaryRedirect)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	start, err := StartDeviceAuth(ctx, srv.URL, DeviceAuthRequest{DeviceName: "laptop"})
	if err != nil {
		t.Fatalf("StartDeviceAuth failed: %v", err)
	}
	if start.DeviceCode != "dev_code_123" || start.UserCode != "ABCD-EFGH" {
		t.Fatalf("unexpected start response: %+v", start)
	}

	_, oauthErr, err := PollDeviceToken(ctx, srv.URL, start.DeviceCode)
	if err != nil || oauthErr != "authorization_pending" {
		t.Fatalf("poll 1: got oauthErr=%q err=%v", oauthErr, err)
	}

	_, oauthErr, err = PollDeviceToken(ctx, srv.URL, start.DeviceCode)
	if err != nil || oauthErr != "slow_down" {
		t.Fatalf("poll 2: got oauthErr=%q err=%v", oauthErr, err)
	}

	tok, oauthErr, err := PollDeviceToken(ctx, srv.URL, start.DeviceCode)
	if err != nil || oauthErr != "" || tok.AccessToken != "cd_tok_secret" {
		t.Fatalf("poll 3: got tok=%+v oauthErr=%q err=%v", tok, oauthErr, err)
	}

	// Verify 307 redirects are rejected instead of followed.
	if _, err := StartDeviceAuth(ctx, srv.URL+"/redirect", DeviceAuthRequest{DeviceName: "laptop"}); err == nil {
		t.Fatal("expected StartDeviceAuth to reject redirect")
	}
	if _, _, err := PollDeviceToken(ctx, srv.URL+"/redirect", "dev_code_123"); err == nil {
		t.Fatal("expected PollDeviceToken to reject redirect")
	}
}

func TestIsAuthError(t *testing.T) {
	if !IsAuthError(&APIError{Status: http.StatusUnauthorized, Code: "unauthorized"}) {
		t.Fatal("expected 401 APIError to be an auth error")
	}
	if !IsAuthError(ErrAuthRevoked) {
		t.Fatal("expected ErrAuthRevoked to be an auth error")
	}
	if IsAuthError(&APIError{Status: http.StatusForbidden, Code: "forbidden_path"}) {
		t.Fatal("expected 403 APIError not to be treated as token revocation")
	}
	if IsAuthError(errors.New("network timeout")) {
		t.Fatal("expected generic error not to be an auth error")
	}
}
