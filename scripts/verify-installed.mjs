// Runs on a disposable Windows runner only. All mailbox data is synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const env = process.env;
assert.equal(env.TEST_ENVIRONMENT, "github-hosted");
assert.equal(env.GITHUB_ACTIONS, "true");
assert.equal(process.platform, "win32");
assert.equal(process.argv[2], path.join(env.RUNNER_TEMP, "MostMail-installed", "comail.exe"));
assert.ok(!fs.existsSync(path.join(env.APPDATA, "mostmail-desktop", "comail.db")));
const profile = fs.mkdtempSync(path.join(env.RUNNER_TEMP, "mostmail-test-"));

async function until(label, fn, timeout = 45000) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await wait(300);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + label);
}

const fixture = spawn(env.FIXTURE_PYTHON, ["bridge/verify_bundle.py", "--fixture"], {
  windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
});
let app, socket;
try {
  const server = JSON.parse(await Promise.race([
    once(fixture.stdout, "data").then(([data]) => data.toString()),
    once(fixture, "exit").then(() => { throw new Error("Test mail server exited early"); }),
  ]));
  const port = 19198;
  app = spawn(process.argv[2], [], {
    windowsHide: true, stdio: "ignore", env: {
      ...env, LOCALAPPDATA: profile, REQUESTS_CA_BUNDLE: server.ca, NO_PROXY: "*",
      WEBVIEW2_USER_DATA_FOLDER: path.join(profile, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
    },
  });
  const page = await until("the installed WebView", async () => {
    assert.equal(app.exitCode, null, "MostMail exited before opening its window");
    try {
      const tabs = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
      return tabs.find(tab => tab.type === "page" && new URL(tab.url).hostname === "tauri.localhost");
    } catch { return false; }
  });
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  const pending = new Map();
  socket.onmessage = e => {
    const reply = JSON.parse(e.data);
    const action = pending.get(reply.id);
    if (!action) return;
    pending.delete(reply.id);
    clearTimeout(action.timer);
    if (reply.error || reply.result?.exceptionDetails) {
      const error = reply.error || reply.result.exceptionDetails;
      action.reject(new Error(error.exception?.description ?? error.message ?? error.text));
    } else action.resolve(reply.result.result.value);
  };
  const evaluate = expression => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => reject(new Error("No response from MostMail")), 95000);
    pending.set(request, { resolve, reject, timer });
    socket.send(JSON.stringify({ id: request, method: "Runtime.evaluate",
      params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  const invoke = (cmd, args = {}) => evaluate(
    "window.__TAURI_INTERNALS__.invoke(" + JSON.stringify(cmd) + "," + JSON.stringify(args) + ")",
  );
  await until("first run", () => evaluate("!!window.__TAURI_INTERNALS__ && document.body.innerText.includes('MostMail')"));
  assert.deepEqual(await invoke("list_accounts"), []);
  console.log("Clean profile and welcome screen OK");

  const accounts = [];
  for (const login of ["one", "two"]) {
    const account = await invoke("add_exchange_account", { args: {
      email: login + "@example.test", username: login, password: "synthetic", displayName: login,
      protocol: "eas", server: "https://127.0.0.1:" + server.port,
    } });
    accounts.push(account);
    console.log("Connected synthetic account", login);
  }
  assert.notEqual(accounts[0].id, accounts[1].id);
  await until("both Exchange inboxes", async () => {
    const status = await invoke("mostmail_status");
    return status.length === 2 && status.every(s => s.ready && !s.error);
  });
  for (const { id: accountId, email } of accounts) {
    const login = email.split("@")[0];
    await invoke("sync_address_book", { accountId, grant: false });
    const contacts = await invoke("list_contacts", { accountId, prefix: "" });
    const personal = contacts.filter(c => c.email.endsWith("-contact@example.test"));
    assert.deepEqual(personal.map(c => c.email), [login + "-contact@example.test"]);
    await invoke("sync_now", { accountId });
    const thread = await until("mail in " + login, async () => {
      const list = await invoke("list_threads", { accountId, view: "inbox" });
      return list.threads.find(t => t.subject === "Test inbox " + login);
    });
    assert.equal(thread.accountId, accountId);
    const detail = await invoke("get_thread", { threadId: thread.id });
    const body = await until("cached body for " + login, async () => {
      const result = await invoke("get_body", { messageId: detail.messages[0].id });
      return result.bodyState === "cached" && result;
    });
    assert.ok([body.textBody, body.htmlBody].some(text => text?.includes("Test message for " + login)));
    console.log("Scoped address book and message body OK for", login);
  }

  const draft = { accountId: accounts[0].id, draftId: null, to: [], cc: [], bcc: [],
    subject: "Local draft", bodyText: "Never sent", mode: "new", inReplyToMessageId: null, attachments: [] };
  const { draftId } = await invoke("save_draft", { args: draft });
  assert.equal((await invoke("get_draft", { draftId })).accountId, draft.accountId);
  await invoke("delete_draft", { draftId });
  await invoke("remove_account", { accountId: accounts[0].id });
  assert.deepEqual((await invoke("list_accounts")).map(a => a.id), [accounts[1].id]);
  await invoke("sync_address_book", { accountId: accounts[1].id, grant: false });
  console.log("Local draft and remaining mailbox OK");

  await evaluate("window.__TAURI__.window.getCurrentWindow().close()");
  await until("hidden main window", async () =>
    !(await evaluate("window.__TAURI__.window.getCurrentWindow().isVisible()")));
  await invoke("mostmail_notification_test");
  console.log("Close to tray and notification API OK");
  await invoke("remove_account", { accountId: accounts[1].id });
  const exchange = path.join(profile, "MostMailDesktop", "Exchange");
  await until("cleanup of both mailbox caches", () =>
    !fs.readdirSync(exchange).some(name => /^[0-9a-f]{32}[.-]/.test(name)));
  console.log("Disconnected accounts and cache cleanup OK");
} finally {
  socket?.close();
  if (app && app.exitCode == null) {
    const exit = once(app, "exit");
    app.kill();
    await exit;
  }
  fixture.stdin.end();
}
