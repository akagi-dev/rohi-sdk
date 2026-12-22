import { PREAMBLE, type Channel } from "./client";

export type UrlCheck = { ok: true; url: URL } | { ok: false; message: string };

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validates the address typed by the user and explains what a browser will refuse. */
export function checkUrl(text: string, pageProtocol: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return { ok: false, message: "Enter a WebSocket address such as ws://192.168.1.50:9300/" };
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    return { ok: false, message: "The address must start with ws:// or wss://" };
  }
  if (pageProtocol === "https:" && url.protocol === "ws:" && !LOCAL.has(url.hostname)) {
    return {
      ok: false,
      message:
        "This page is served over HTTPS, so the browser blocks ws:// connections to other machines (mixed content). " +
        "Use a wss:// address behind a TLS proxy, or open the Console from a local copy over http://.",
    };
  }
  return { ok: true, url };
}

/** Opens a plaintext control session: the ROHP preamble, then one Protobuf message per binary frame. */
export function openWebSocket(url: URL, timeoutMs = 8000): Promise<Channel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    let opened = false;
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("The device did not accept the connection in time"));
    }, timeoutMs);

    const channel: Channel = {
      onmessage: null,
      onclose: null,
      send: (data) => socket.send(data as Uint8Array<ArrayBuffer>),
      close: () => socket.close(),
    };
    socket.onopen = () => {
      opened = true;
      clearTimeout(timer);
      socket.send(PREAMBLE);
      resolve(channel);
    };
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) channel.onmessage?.(new Uint8Array(event.data));
    };
    socket.onerror = () => {
      if (!opened) {
        clearTimeout(timer);
        reject(new Error("Could not connect. Check the address, that the device is reachable, and its allowed browser origins."));
      }
    };
    socket.onclose = () => channel.onclose?.(opened ? "The device closed the connection" : "");
  });
}
