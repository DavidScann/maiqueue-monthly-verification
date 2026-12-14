import { describe, expect, it } from "vitest";
import { browserName, errorCode, withCode } from "./failure-report";

describe("failure codes", () => {
  it("keeps an explicit code and classifies the rest by step and message", () => {
    expect(errorCode("SEGA could not be reached. (code R-SEGA)", { step: "scan", role: "", phase: "" })).toBe("R-SEGA");
    expect(errorCode("Game login expired. Sign in again.", { step: "proof", role: "rating", phase: "prepare" })).toBe("P-RATING-PREPARE-LOGIN");
    expect(errorCode("SEGA signed this verification out because…", { step: "scan", role: "", phase: "" })).toBe("SCAN-DISPLACED");
    expect(errorCode("Secure verification timed out.", { step: "proof", role: "record", phase: "setup" })).toBe("P-RECORD-SETUP-TIMEOUT");
    expect(errorCode("something new", { step: "load", role: "", phase: "" })).toBe("LOAD-ERROR");
    const scan = { step: "scan", role: "", phase: "" } as const;
    expect(errorCode("No eligible recent play was available for this month’s exact chart. Play the song, then try again.", scan)).toBe("SCAN-NOPLAY");
    expect(errorCode("Your current rating is 16.20. EXPERT requires a lower rating for your first accepted score.", scan)).toBe("SCAN-RATING");
    expect(errorCode("The game record changed during selection. Check recent plays again.", scan)).toBe("SCAN-CHANGED");
    expect(errorCode("Too many recent plays. The game portal format needs an update.", scan)).toBe("SCAN-FORMAT");
    expect(withCode("Failed.", "X-1")).toBe("Failed. (code X-1)");
    expect(withCode("Failed. (code R-NET)", "X-1")).toBe("Failed. (code R-NET)");
  });
  it("reduces the user agent to a short browser and OS name", () => {
    expect(browserName("Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.3 Mobile/15E148 Safari/604.1")).toBe("Safari 16.3 (iOS 16.3)");
    expect(browserName("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36")).toBe("Chrome 126 (Android 14)");
    expect(browserName("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Discord/220.0")).toBe("in-app browser (iOS 17.5)");
    expect(browserName("x".repeat(300))).toMatch(/^[A-Za-z0-9_ .()/:;,+-]{0,96}$/);
  });
});
