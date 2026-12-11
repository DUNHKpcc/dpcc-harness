import { describe, expect, it } from "vitest";
import {
  domButtonToIronRdp,
  lookupRdpScancode,
  SCANCODE_ALT_LEFT,
  SCANCODE_CTRL_LEFT,
  SCANCODE_DELETE,
} from "../rdp-scancodes";

describe("rdp-scancodes", () => {
  it("maps standard and extended KeyboardEvent codes to PS/2 Set 1 scancodes", () => {
    expect(lookupRdpScancode("Escape")).toBe(0x0001);
    expect(lookupRdpScancode("KeyA")).toBe(0x001e);
    expect(lookupRdpScancode("ControlLeft")).toBe(SCANCODE_CTRL_LEFT);
    expect(lookupRdpScancode("AltLeft")).toBe(SCANCODE_ALT_LEFT);
    expect(lookupRdpScancode("Delete")).toBe(SCANCODE_DELETE);
    expect(lookupRdpScancode("ArrowUp")).toBe(0xe048);
    expect(lookupRdpScancode("UnknownKey")).toBeNull();
  });

  it("maps DOM mouse buttons to IronRDP button indices", () => {
    expect(domButtonToIronRdp(0)).toBe(0);
    expect(domButtonToIronRdp(1)).toBe(1);
    expect(domButtonToIronRdp(2)).toBe(2);
    expect(domButtonToIronRdp(99)).toBeNull();
  });
});
