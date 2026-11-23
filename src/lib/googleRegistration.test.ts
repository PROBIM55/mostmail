import { describe, expect, it } from "vitest";
import { readGoogleRegistration } from "./googleRegistration";

const sample = { client_id: "123-test.apps.googleusercontent.com", client_secret: "sample-only" };

describe("Google desktop registration", () => {
  it("imports only the two registration fields from the desktop export", () => {
    expect(readGoogleRegistration(JSON.stringify({installed: {...sample, token_uri: "https://example.test/"}})))
      .toEqual({googleClientId: sample.client_id, googleClientSecret: sample.client_secret});
  });
  it.each([null, {web: sample}, {type: "service_account"}, {installed: {client_id: sample.client_id}},
    {installed: {...sample, client_id: "example.test"}}])("rejects incompatible exports", input => {
    expect(readGoogleRegistration(JSON.stringify(input))).toBeNull();
  });
  it("does not propagate file content in a parse error", () => {
    expect(readGoogleRegistration("invalid file")).toBeNull();
  });
});
