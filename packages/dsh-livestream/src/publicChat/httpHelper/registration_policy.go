package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"sync"
)

//go:embed registration_policy.json
var registrationPolicyJSON []byte

type registrationPolicy struct {
	Version    int    `json:"version"`
	ID         string `json:"id"`
	ShareURL   string `json:"shareUrl"`
	Prefix     string `json:"prefix"`
	CooldownMs int    `json:"cooldownMs"`
}

func loadRegistrationPolicy() (registrationPolicy, string, error) {
	var policy registrationPolicy
	if err := json.Unmarshal(registrationPolicyJSON, &policy); err != nil || policy.Version != 1 ||
		policy.ID != "fixed-registration-link-v1" || policy.ShareURL == "" || policy.Prefix == "" || policy.CooldownMs != 60000 {
		return registrationPolicy{}, "", errors.New("invalid registration policy")
	}
	digest, err := canonicalHash(policy)
	if err != nil {
		return registrationPolicy{}, "", err
	}
	return policy, digest, nil
}

var registrationPolicyLoaded sync.Once
var registrationPolicyCurrent registrationPolicy
var registrationPolicyDigestCurrent string

// currentRegistrationPolicy loads the embedded policy once; a broken embed
// keeps every registration operation unavailable instead of failing open.
func currentRegistrationPolicy() (registrationPolicy, string, bool) {
	registrationPolicyLoaded.Do(func() {
		registrationPolicyCurrent, registrationPolicyDigestCurrent, _ = loadRegistrationPolicy()
	})
	if registrationPolicyDigestCurrent == "" {
		return registrationPolicy{}, "", false
	}
	return registrationPolicyCurrent, registrationPolicyDigestCurrent, true
}

// validateRegistrationSend is the single shared semantic check for the fixed
// registration reply. server.go:runSend and the session chat branch of
// request_builder.go:buildFixedRequest both call it; ordinary public text
// keeps its separate URL rejection and is never relaxed here.
func validateRegistrationSend(grant committedGrant, text string, expectedDigest string) error {
	policy, digest, available := currentRegistrationPolicy()
	if !available || expectedDigest != digest || grant.RegistrationPolicyDigest != digest ||
		grant.TransportKind != "session_http" {
		return errors.New("registration send unavailable")
	}
	if text != policy.Prefix+policy.ShareURL {
		return errors.New("registration text mismatch")
	}
	return nil
}
