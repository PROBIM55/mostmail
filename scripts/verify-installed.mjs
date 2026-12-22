// Runs on a disposable Windows runner only. All mailbox data is synthetic.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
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
// Use the disposable runner's normal LocalAppData permissions, outside
// the Actions checkout and temporary installer directory.
const exchange = path.join(env.LOCALAPPDATA, "MostMailDesktop", "Exchange");
assert.ok(!fs.existsSync(exchange));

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
  const userData = fs.mkdtempSync(path.join(env.LOCALAPPDATA, "MostMail-WebView-"));
  const activePort = path.join(userData, "DevToolsActivePort");
  app = spawn(process.argv[2], [], {
    cwd: path.dirname(process.argv[2]), windowsHide: true, stdio: ["ignore", "ignore", "inherit"], env: {
      ...env, REQUESTS_CA_BUNDLE: server.ca, NO_PROXY: "*",
      WEBVIEW2_USER_DATA_FOLDER: userData,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--disable-gpu --remote-debugging-address=127.0.0.1 --remote-debugging-port=0",
    },
  });
  let lastStatus;
  const page = await until("the installed WebView", async () => {
    assert.equal(app.exitCode, null, "MostMail exited before opening its window");
    let status;
    try {
      const portFile = [activePort, path.join(userData, "EBWebView", "DevToolsActivePort")].find(p => fs.existsSync(p));
      if (!portFile) {
        if (lastStatus !== "missing") console.log("Waiting for the WebView2 debug port file");
        lastStatus = "missing";
        return false;
      }
      const port = Number.parseInt(fs.readFileSync(portFile, "utf8"), 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        if (lastStatus !== "invalid") console.log("Waiting for a valid WebView2 port");
        lastStatus = "invalid";
        return false;
      }
      const tabs = await (await fetch("http://127.0.0.1:" + port + "/json/list",
        { signal: AbortSignal.timeout(2000) })).json();
      const target = tabs.find(tab => ["page", "webview"].includes(tab.type) &&
        /^https?:\/\/tauri\.localhost(?:\/|$)/.test(tab.url) &&
        ["127.0.0.1", "localhost"].some(host =>
          tab.webSocketDebuggerUrl?.startsWith("ws://" + host + ":" + port + "/devtools/")));
      if (target) return target;
      status = "Waiting for page, targets: " + tabs.map(t => {
        const origin = URL.canParse(t.url) ? new URL(t.url).origin : "initializing";
        return t.type + " " + origin;
      }).join(",");
    } catch (e) {
      status = e.cause?.code ?? "Starting WebView2";
    }
    if (lastStatus !== status) console.log(status);
    lastStatus = status;
    return false;
  }, 75000).catch(error => {
    const powershell = path.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(powershell, ["-NoProfile", "-Command",
      "Get-Process comail,msedgewebview2 -ErrorAction SilentlyContinue | Select-Object Name,MainWindowTitle,Responding,SessionId | Format-Table | Out-Host; exit 0"],
      { stdio: "inherit", windowsHide: true });
    console.log("Profile created:", fs.existsSync(path.join(env.APPDATA, "mostmail-desktop", "comail.db")));
    console.log("WebView initialized:", fs.readdirSync(userData).length > 0);
    throw error;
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
  await until("first run", () => evaluate("!!window.__TAURI_INTERNALS__ && document.body?.innerText.includes('MostMail')"));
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
