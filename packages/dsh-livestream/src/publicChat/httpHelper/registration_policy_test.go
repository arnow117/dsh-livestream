package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestRegistrationPolicyPublicDefaultInert verifies the public build ships no
// registration target: the embedded policy declares an empty share URL, the
// helper keeps every registration operation unavailable (fail closed) instead
// of advertising a digest or sending an empty/example link, and the declared
// shape stays otherwise unchanged.
func TestRegistrationPolicyPublicDefaultInert(t *testing.T) {
	var declared registrationPolicy
	if err := json.Unmarshal(registrationPolicyJSON, &declared); err != nil {
		t.Fatal(err)
	}
	if declared.Version != 1 || declared.ID != "fixed-registration-link-v1" || declared.Prefix == "" || declared.CooldownMs != 60000 {
		t.Fatal("public policy shape drifted")
	}
	if declared.ShareURL != "" {
		t.Fatal("public policy must not embed a registration entry")
	}
	if strings.Contains(strings.ToLower(declared.Prefix), "http") || strings.Contains(declared.Prefix, "://") {
		t.Fatal("public prefix must not carry a link")
	}
	if _, _, err := loadRegistrationPolicy(); err == nil {
		t.Fatal("an empty share URL must fail policy loading")
	}
	if _, digest, available := currentRegistrationPolicy(); available || digest != "" {
		t.Fatal("registration must stay unavailable with an empty digest")
	}
	if err := validateRegistrationSend(committedGrant{}, declared.Prefix, strings.Repeat("ab", 32)); err == nil {
		t.Fatal("registration send must stay unavailable without an active policy")
	}
}
