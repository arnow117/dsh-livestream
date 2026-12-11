package main

import (
	"bytes"
	"encoding/json"
)

var proposalJSONKeys = []string{
	"version", "transportKind", "buildDigest", "instanceId", "senderProcessNonce", "senderConnectionGeneration",
	"authorizationId", "captureId", "qualificationDigest", "qualificationRevision", "identityEpoch", "accountRecordId",
	"principalUid", "roomId", "platformRoomId", "helperProcessNonce", "authContextId", "authContextRevision", "materialDigest",
	"rawSourceSessionId", "rawSourceConnectionGeneration", "rawBrowserContextId", "roomBindingProofDigest", "inputConnectionGeneration",
	"liveEpoch", "liveEpochStartedAtMs",
}

// exactGrantShapeJSON keeps the original exact key set and only appends the
// two optional extensions: writeLimit and the FEAT-016 registration policy
// digest. Any other key still rejects the whole payload.
func exactGrantShapeJSON(raw json.RawMessage, keys []string) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	if limit, present := fields["writeLimit"]; present {
		if !bytes.Equal(bytes.TrimSpace(limit), []byte("1")) || string(fields["transportKind"]) != `"session_http"` {
			return false
		}
		keys = append(keys, "writeLimit")
	}
	if digest, present := fields["registrationPolicyDigest"]; present {
		var value string
		if json.Unmarshal(digest, &value) != nil || !validDigest(value) {
			return false
		}
		keys = append(keys, "registrationPolicyDigest")
	}
	return factFields(raw, keys...)
}

func exactProposalJSON(raw json.RawMessage) bool {
	return exactGrantShapeJSON(raw, append([]string{}, proposalJSONKeys...))
}

func exactGrantJSON(raw json.RawMessage) bool {
	keys := append(append([]string{}, proposalJSONKeys...), "grantId", "authorizedAtMs")
	return exactGrantShapeJSON(raw, keys)
}

func exactSendJSON(raw json.RawMessage) bool {
	keys := []string{"requestId", "sourceKey", "requestHash", "sourceKind", "grant", "text"}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	if kind, present := fields["contentKind"]; present {
		if string(kind) != `"registration_link"` {
			return false
		}
		keys = append(keys, "contentKind")
	}
	if !factFields(raw, keys...) {
		return false
	}
	return json.Unmarshal(raw, &fields) == nil && exactGrantJSON(fields["grant"])
}

func exactReconcileJSON(raw json.RawMessage) bool {
	if !factFields(raw, "controlId", "ref", "factsRevision", "factsDigest", "facts", "originControlPayloadHash") {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil ||
		!factFields(fields["ref"], "requestId", "sourceKey", "requestHash", "helperPayloadHash", "textDigest", "grant") {
		return false
	}
	var ref map[string]json.RawMessage
	return json.Unmarshal(fields["ref"], &ref) == nil && exactGrantJSON(ref["grant"])
}
