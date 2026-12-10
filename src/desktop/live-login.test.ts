import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { verifyLoginDom } from "./live-login";

function page() {
  class Input {
    isConnected = true;
    disabled = false;
    readOnly = false;
    type = "password";
    autocomplete = "current-password";
    parentElement = null;
    hidden = false;
    matches() {
      return this.disabled;
    }
    closest() {
      return this.hidden ? {} : null;
    }
    getBoundingClientRect() {
      return {
        left: 10,
        top: 10,
        right: 110,
        bottom: 30,
        width: 100,
        height: 20,
      };
    }
  }
  const input = new Input();
  const style = { display: "block", visibility: "visible", opacity: "1" };
  const document = {
    activeElement: input,
    elementFromPoint: () => input as unknown,
  };
  const window: { top?: unknown } = {};
  window.top = window;
  const location = { href: "https://example.com/" };
  const globals = {
    document,
    window,
    location,
    HTMLInputElement: Input,
    getComputedStyle: () => style,
    innerWidth: 1000,
    innerHeight: 1000,
  };
  return {
    input,
    style,
    document,
    window,
    location,
    verify(field = "password") {
      return runInNewContext(
        `(${verifyLoginDom.toString()})(${JSON.stringify(field)}, 'https://example.com/')`,
        globals,
      );
    },
  };
}

test("live DOM accepts a visible focused password input", () => {
  expect(page().verify()).toBe(true);
});
test("live DOM refuses password values in ordinary text fields", () => {
  const p = page();
  p.input.type = "text";
  expect(p.verify()).toBe(false);
});
test("live DOM requires explicit one-time-code autocomplete for OTPs", () => {
  const p = page();
  p.input.type = "text";
  p.input.autocomplete = "";
  expect(p.verify("one_time_code")).toBe(false);
  p.input.autocomplete = "one-time-code";
  expect(p.verify("one_time_code")).toBe(true);
});
test("live DOM refuses a navigated document", () => {
  const p = page();
  p.location.href = "https://evil.example/";
  expect(p.verify()).toBe(false);
});
test("live DOM refuses disabled inputs", () => {
  const p = page();
  p.input.disabled = true;
  expect(p.verify()).toBe(false);
});
test("live DOM refuses readonly inputs", () => {
  const p = page();
  p.input.readOnly = true;
  expect(p.verify()).toBe(false);
});
test("live DOM refuses transparent inputs", () => {
  const p = page();
  p.style.opacity = "0";
  expect(p.verify()).toBe(false);
});
test("live DOM refuses hidden ancestors", () => {
  const p = page();
  p.input.hidden = true;
  expect(p.verify()).toBe(false);
});
test("live DOM refuses covered inputs", () => {
  const p = page();
  p.document.elementFromPoint = () => ({});
  expect(p.verify()).toBe(false);
});
test("live DOM refuses cross-frame login targets", () => {
  const p = page();
  p.window.top = {};
  expect(p.verify()).toBe(false);
});
