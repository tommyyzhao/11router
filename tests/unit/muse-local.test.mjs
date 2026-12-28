import { test } from "node:test";
import assert from "node:assert/strict";
import { completion, handleMuseLocal, localPeer, piTask, readAgentEvents } from "../../src/sse/handlers/museLocal.js";

const peer = { "x-9r-real-ip": "127.0.0.1", "x-9r-peer-token": "test" };
const request = headers => new Request("http://localhost/v1/chat/completions", { headers });
const body = { messages: [{role:"user",content:"hello"}], model: "muse-local/muse-wonder-1.0-contributor" };

test("local requests require socket proof, no proxy, no browser and an explicit opt-in", async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.NINEROUTER_PEER_TOKEN = "test";
  delete process.env.NINEROUTER_MUSE_CLI;
  assert.equal(localPeer(request(peer)), true);
  assert.equal((await handleMuseLocal(request(peer), body)).status, 403);
  process.env.NINEROUTER_MUSE_CLI = "/missing";
  for (const patch of [{ "x-9r-real-ip": "192.0.2.1" }, { "x-9r-peer-token": "wrong" }, { "x-9r-via-proxy": "1" }, { origin: "http://localhost" }])
    assert.equal((await handleMuseLocal(request({...peer,...patch}), body)).status, 403);
  for (const patch of [{ model: "muse-local/test" }, { messages: [{content:[{type:"image_url"}]}] }, { tools: [null] }])
    assert.equal((await handleMuseLocal(request(peer), {...body,...patch})).status, 400);
});

test("only final text and usage go back to Pi", async () => {
  const events = [
    { payload_type: "run.reasoning", payload: { text: "private" } },
    { payload_type: "run.usage", payload: { models: [{ input_tokens: 41, output_tokens: 1 }] } },
    { payload_type: "run.terminal.completed", payload: { text: JSON.stringify({reply:"OK", calls:[]}) } },
  ].map(e => JSON.stringify(e));
  assert.throws(() => readAgentEvents(events[0]));
  const result = await completion(body, readAgentEvents(events.join("\n"))).json();
  assert.equal(result.usage.total_tokens, 42);
  assert.deepEqual(result.choices[0].message, {role:"assistant",content:"OK"});
  assert.equal(result.choices[0].finish_reason, "stop");
});

test("only advertised functions with object arguments are returned to Pi", async () => {
  const output = { reply:"", calls:[{name:"read",arguments:'{"path":"check.txt"}'}] };
  assert.throws(() => completion(body, output));
  const chat = {...body, stream:true, tools:[{function:{name:"read"}}]};
  const wire = await completion(chat, output).text();
  assert.match(wire, /"finish_reason":"tool_calls"/);
  assert.match(wire, /data: \[DONE\]\n\n$/);
  for (const args of ["null","[1]","invalid"]) {
    output.calls[0].arguments = args;
    assert.throws(() => completion(chat, output));
  }
});

test("the tool summary follows Pi's current selection even after a read-only turn", () => {
  const messages = [{ role: "assistant", content: "I cannot run shell commands here" }];
  for (const selection of [[], ["read"], ["bash", "edit", "write", "read"]]) {
    const tools = selection.map(name => ({ type: "function", function: { name } }));
    const task = piTask({ messages, tools });
    const summary = task.split("\n").find(line => line.startsWith("Available Pi workspace tools:"));
    for (const name of ["read", "bash", "edit", "write"]) {
      assert.equal(summary.includes(name), selection.includes(name));
    }
    assert.deepEqual(JSON.parse(task.split("\n").at(-1)), { messages, tools });
  }
});
