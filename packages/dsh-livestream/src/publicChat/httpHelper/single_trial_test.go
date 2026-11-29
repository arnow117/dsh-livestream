package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSingleGrantStrictPresence(t *testing.T) {
	_, proposal := grantFixture(t)
	raw, err := json.Marshal(proposal)
	if err != nil || !exactProposalJSON(raw) {
		t.Fatal("old proposal rejected")
	}
	for _, value := range []string{"0", "null", "2", "\"1\""} {
		candidate := append(append([]byte{}, raw[:len(raw)-1]...), []byte(`,"writeLimit":`+value+`}`)...)
		if exactProposalJSON(candidate) {
			t.Fatalf("invalid limit accepted: %s", value)
		}
	}
	proposal.TransportKind = "session_http"
	proposal.WriteLimit = 1
	raw, err = json.Marshal(proposal)
	if err != nil || !exactProposalJSON(raw) {
		t.Fatal("single proposal rejected")
	}
}

func TestSingleGrantConsumesBudgetAtRegistration(t *testing.T) {
	authority, proposal := grantFixture(t)
	proposal.WriteLimit = 1
	grant := committedGrant{grantProposal: proposal, GrantID: "grant", AuthorizedAtMs: authority.now().UnixMilli()}
	authority.active = &grant
	authority.records[grant.AuthorizationID] = grantRecord{kind: "authorize", state: "authorized", grant: &grant}
	digest := strings.Repeat("d", 64)
	first, _, err := authority.beginSend("first", "source-one", digest, grant)
	if err != nil || first == nil {
		t.Fatal("first registration failed")
	}
	duplicate, _, err := authority.beginSend("first", "source-one", digest, grant)
	if err != nil || duplicate != nil {
		t.Fatal("duplicate acquired a boundary")
	}
	authority.inFlight = false
	authority.activeRequestID = ""
	next, _, err := authority.beginSend("second", "source-two", digest, grant)
	if err == nil || next != nil {
		t.Fatal("second registration acquired a boundary")
	}
}

func TestLegacyGrantCanonicalAndFrozenLimit(t *testing.T) {
	authority, proposal := grantFixture(t)
	proposal.WriteLimit = 1
	rejected, err := authority.bind(proposal)
	if err != nil || rejected.state != "rejected" {
		t.Fatal("frozen transport accepted a limited grant")
	}
	legacy := grantProposal{
		Version: "dsh-public-chat-v1", TransportKind: "frozen_http", BuildDigest: strings.Repeat("a", 64),
		InstanceID: "instance", SenderProcessNonce: "sender", SenderConnectionGeneration: 1,
		AuthorizationID: "authorization", CaptureID: "capture", QualificationDigest: strings.Repeat("b", 64),
		QualificationRevision: 1, IdentityEpoch: 1, AccountRecordID: "record", PrincipalUID: "18446744073709551615",
		RoomID: "00101", PlatformRoomID: "202", HelperProcessNonce: "helper", AuthContextID: "context",
		AuthContextRevision: 1, MaterialDigest: strings.Repeat("c", 64), RawSourceSessionID: "raw-session",
		RawSourceConnectionGeneration: 1, RawBrowserContextID: "raw-context", RoomBindingProofDigest: strings.Repeat("d", 64),
		InputConnectionGeneration: 1, LiveEpoch: "live", LiveEpochStartedAtMs: 1000,
	}
	if proposalDigest(legacy) != "4c882c2f2b61956b68ed38985eacb9b526b1c217b0be07c3929d576a18153566" {
		t.Fatal("legacy canonical bytes changed")
	}
}
