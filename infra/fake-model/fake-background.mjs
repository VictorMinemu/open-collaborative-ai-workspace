import { EventEmitter } from "node:events";

// Local fixtures only. This server never accepts a URL, provider key, user or organization.
// Keep one registry per fake. Only opaque lane IDs and aggregate counts leave the control routes.
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PREFIX = "/__fake/background";
const HOLD = /\[\[bg-hold:([a-f0-9-]{36})\]\]/;
const MAX_LANES = 8;

export function createFakeBackground({ readBody, sendJson }) {
  const held = new Map(),
    generations = new Map();
  const events = new EventEmitter();
  const pendingGenerations = new Set();
  let nextLane;
  let arrived = 0,
    settled = 0,
    aborted = 0;
  const stats = () => ({ arrived, settled, aborted, held: [...held.keys()], generations: generations.size });
  const changed = () => events.emit("changed");

  // The isolated installed-cell test programs a single synthetic conversation.
  // No directive is honored until a fixture with matching random IDs is armed.
  let proof;
  const snapshot = () => ({ events: proof?.timeline ?? [] });
  const record = (event, lane) => {
    if (!proof || proof.timeline.length >= 64) return;
    proof.timeline.push({ event, lane, at: Date.now() });
    changed();
  };
  const signalled = (stage) => {
    if (!proof) return false;
    const has = (event, lane) => proof.timeline.some((e) => e.event === event && (!lane || e.lane === lane));
    switch (stage) {
      case "reviewStarted":
        return has("start", proof.id);
      case "reviewStopped":
        return has("abort", proof.id);
      case "reviewed":
        return has("reviewed");
      case "overlap":
        return held.has(proof.first) && held.has(proof.second);
      case "queued":
        return has("queued");
      case "yield":
        return has("yield");
      case "firstStopped":
        return has("abort", proof.first);
      case "bothStopped":
        return has("abort", proof.first) && has("abort", proof.second);
      case "firstReturned":
        return has("reported", proof.first);
      case "secondReturned":
        return has("reported", proof.second);
      case "finished":
        return has("finished");
      default:
        return false;
    }
  };
  async function signal(res, id, stage, done) {
    if (
      !proof ||
      id !== proof.id ||
      events.listenerCount("changed") >= 8 ||
      ![
        "reviewStarted",
        "reviewStopped",
        "reviewed",
        "overlap",
        "yield",
        "queued",
        "firstStopped",
        "bothStopped",
        "firstReturned",
        "secondReturned",
        "finished",
      ].includes(stage)
    )
      return done(404);
    const p = proof;
    const failed = () =>
      p !== proof ||
      p.timeline
        .slice(count)
        .some((e) =>
          ["expired", "missing", "rejected", "crossed", "no_assignment", "no_parent"].includes(e.event),
        );
    const count = p.timeline.length;
    const status = await new Promise((resolve) => {
      const finish = (status) => {
        clearTimeout(timer);
        events.off("changed", check);
        res.off("close", cancel);
        resolve(status);
      };
      const cancel = () => finish(408);
      const check = () => {
        if (signalled(stage)) finish(200);
        else if (failed() && p.timeline.length > count) finish(409);
      };
      const timer = setTimeout(cancel, 60000).unref();
      events.on("changed", check);
      res.once("close", cancel);
      check();
    });
    return res.destroyed || done(status, snapshot());
  }
  function arm(body, done) {
    if (body?.kind === "review" || body?.kind === "heldReview") {
      const ids = [body.id, body.criterion, body.nonce];
      if (
        Object.keys(body).length !== 4 ||
        !ids.every((v) => typeof v === "string" && ID.test(v)) ||
        new Set(ids).size !== ids.length
      )
        return done(422);
      if (held.size || body.id === proof?.id) return done(409);
      proof = { ...body, timeline: [], turn: 0 };
      changed();
      return done(201);
    }
    if (!body || Object.keys(body).length !== 5 || typeof body.queued !== "boolean") return done(422);
    const ids = [body.id, body.first, body.second, body.anchor];
    if (!ids.every((id) => typeof id === "string" && ID.test(id)) || new Set(ids).size !== 4)
      return done(422);
    if (held.size || body.id === proof?.id) return done(409);
    proof = { ...body, turn: 0, started: new Set(), timeline: [] };
    changed();
    return done(201);
  }
  function decide(body, lastUser) {
    if (!proof) return null;
    const p = proof;
    const offered = new Set((body.tools ?? []).map((t) => t?.function?.name));
    function tool(lane, name, args) {
      if (!offered.has(name)) {
        record("missing", lane);
        return false;
      }
      return { call: { name, args } };
    }
    // Ignore assistant and tool arguments. A private dispatch must carry
    // exactly one provider challenge in the supplied assignment. Session
    // reminders may follow it, so the final user message alone is insufficient.
    const supplied = (body.messages ?? [])
      .filter((m) => ["user", "developer", "system"].includes(m.role))
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
      .join("\n");
    if (p.kind === "review" || p.kind === "heldReview") {
      if (
        p.turn ||
        offered.size ||
        !supplied.includes(`Check the due date for case ${p.nonce}`) ||
        !supplied.includes(p.id) ||
        !supplied.includes(p.criterion) ||
        supplied.includes("[[bg-parent:") ||
        supplied.includes("Review the deadline for record")
      ) {
        record("rejected", p.id);
        return false;
      }
      p.turn++;
      if (p.kind === "heldReview") return { lane: p.id, reply: "Unexpected late reply" };
      record("reviewed", p.id);
      return {
        reply: JSON.stringify({
          items: [
            {
              criterionId: p.criterion,
              outcome: "review",
              references: [{ kind: "date", id: p.id, version: "1" }],
            },
          ],
        }),
      };
    }
    const own = offered.has("ocw_subagent_result");
    const options = [p.first, p.second].filter((id) =>
      supplied.includes(`Review the deadline for record ${id}`),
    );
    if (
      own &&
      (options.length > 1 || supplied.includes(`[[bg-parent:${p.id}]]`) || offered.has("ocw_subagent_launch"))
    ) {
      record("crossed", p.id);
      return false;
    }
    const child =
      options.length === 1 && (own || !offered.has("ocw_subagent_launch")) ? options[0] : undefined;
    const references = [{ kind: "message", id: p.anchor, version: "1" }];
    if (child) {
      if (p.started.has(child)) {
        const accepted = body.messages.some(
          (m) =>
            m.role === "tool" &&
            /"ok"\s*:\s*true/.test(
              typeof m.content === "string" ? m.content : JSON.stringify(m.content).replaceAll('\\"', '"'),
            ),
        );
        record(accepted ? "reported" : "rejected", child);
        return { reply: "PRIVATE_PROOF_OUTPUT" };
      }
      const text = child === p.first ? "West confirmed" : "East confirmed";
      const step = tool(child, "ocw_subagent_result", { status: "complete", claims: [{ text, references }] });
      if (!step) return false;
      p.started.add(child);
      return { ...step, lane: child };
    }
    // A real continuation carries the original goal in structured task
    // context. Its newest user message is the same fixed sentence every time.
    // Ignore assistant and tool history, which may describe either sibling.
    const marker = `[[bg-parent:${p.id}]]`;
    if (!lastUser.includes(marker) && !supplied.includes(marker)) {
      record(own ? "no_assignment" : offered.has("ocw_subagent_launch") ? "no_parent" : "unmatched", p.id);
      return null;
    }
    if (p.turn < 2) {
      const lane = p.turn === 0 ? p.first : p.second;
      const step = tool(p.id, "ocw_subagent_launch", {
        name: p.turn === 0 ? "West" : "East",
        assignment: `Review the deadline for record ${lane}`,
        references,
      });
      if (step) {
        p.turn++;
        record("launch", lane);
      }
      return step;
    }
    const results = body.messages
      .filter((m) => m.role === "tool")
      .map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content).replaceAll('\\"', '"'),
      );
    if (p.queued && p.turn === 2) {
      const helperId = results
        .map((text) => /"helperId"\s*:\s*"([0-9a-f-]{36})"/.exec(text)?.[1])
        .find(Boolean);
      if (!helperId) {
        record("rejected", p.id);
        return false;
      }
      const step = tool(p.id, "ocw_subagent_send", { helperId, text: "Review the second date." });
      if (step) p.turn++;
      return step;
    }
    if (p.turn === (p.queued ? 3 : 2)) {
      if (p.queued) record(/"ok"\s*:\s*true/.test(results.at(-1)) ? "queued" : "rejected", p.first);
      p.turn++;
      record("yield", p.id);
      // An addressed group task must reply on the pinned gateway. NO_REPLY
      // would cause an additional recovery generation.
      return { reply: "I will compare the dates when both checks have finished." };
    }
    if (p.turn === (p.queued ? 4 : 3)) {
      const step = tool(p.id, "ocw_task_finish", {
        outcome: "blocked",
        summary: "The dates still need confirmation.",
      });
      if (step) p.turn++;
      return step;
    }
    record(
      results.at(-1)?.includes("Task ended as blocked. Tell the person what you need from them to go on.")
        ? "finished"
        : "rejected",
      p.id,
    );
    return { reply: "Which date should I use for the delivery?" };
  }

  async function handleFakeBackground(req, res, url) {
    const path = url.pathname;
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false;
    const done = (status, body = {}) => {
      sendJson(res, status, body);
      return true;
    };
    if (req.method === "GET" && path === `${PREFIX}/proof`) return done(200, snapshot());
    if (req.method === "GET" && path.startsWith(`${PREFIX}/proof/`)) {
      const parts = path.slice(PREFIX.length + 7).split("/");
      return parts.length === 2 ? signal(res, parts[0], parts[1], done) : done(404);
    }
    if (req.method === "GET" && path === PREFIX) return done(200, stats());
    if (req.method === "GET" && path === `${PREFIX}/barrier`) {
      const n = Number(url.searchParams.get("arrived")),
        cancelled = Number(url.searchParams.get("aborted"));
      if (
        !Number.isSafeInteger(n) ||
        n < 1 ||
        !Number.isSafeInteger(cancelled) ||
        cancelled < 0 ||
        events.listenerCount("changed") >= 8
      )
        return done(400);
      // A single awaited notification instead of polling or guessing how long a model takes.
      await new Promise((resolve) => {
        const complete = () => {
          clearTimeout(timer);
          events.off("changed", check);
          res.off("close", complete);
          resolve();
        };
        const check = () => {
          if (arrived >= n && aborted >= cancelled) complete();
        };
        const timer = setTimeout(complete, 60000).unref();
        events.on("changed", check);
        res.once("close", complete);
        check();
      });
      if (res.destroyed) return true;
      return done(arrived >= n && aborted >= cancelled ? 200 : 408, stats());
    }
    if (req.method === "GET" && path === `${PREFIX}/receipt`) {
      const generationId = url.searchParams.get("generationId");
      const saved = ID.test(generationId) ? generations.get(generationId) : null;
      return saved ? done(200, saved) : done(404);
    }
    if (req.method !== "POST") return done(404);
    const body = await readBody(req);
    if (path === `${PREFIX}/proof`) return arm(body, done);
    if (path === `${PREFIX}/hold-next`) {
      if (typeof body?.lane !== "string" || !ID.test(body.lane) || Object.keys(body).length !== 1)
        return done(422);
      if (nextLane || held.has(body.lane)) return done(409);
      nextLane = body.lane;
      return done(204);
    }
    if (path === `${PREFIX}/release`) {
      if (!ID.test(body?.lane) || Object.keys(body).length !== 1) return done(422);
      const release = held.get(body.lane);
      if (!release) return done(404);
      release();
      return done(204);
    }
    if (path === `${PREFIX}/generate`) {
      // This backend defines one UTF-8 byte as one input token. It performs exactly one
      // synthetic completion of one token and has no tools, retries, hidden input or reasoning.
      if (
        !body ||
        Object.keys(body).length !== 6 ||
        body.model !== "ocw-bounded-v1" ||
        typeof body.input !== "string" ||
        !Number.isSafeInteger(body.maxInputTokens) ||
        body.maxInputTokens < 1 ||
        body.maxInputTokens > 1024 ||
        typeof body.generationId !== "string" ||
        !ID.test(body.generationId) ||
        body.maxOutputTokens !== 1 ||
        body.maxCalls !== 1
      )
        return done(422);
      const inputTokens = Buffer.byteLength(body.input);
      if (!inputTokens || inputTokens > body.maxInputTokens) return done(422);
      if (generations.has(body.generationId) || pendingGenerations.has(body.generationId)) return done(409);
      if (generations.size + pendingGenerations.size >= 10000) return done(429);
      if (nextLane) {
        const lane = nextLane;
        nextLane = undefined;
        pendingGenerations.add(body.generationId);
        try {
          if (!(await waitForRelease(res, lane, false))) return true;
        } finally {
          pendingGenerations.delete(body.generationId);
        }
      }
      const receipt = {
        generationId: body.generationId,
        assessment: "review",
        inputTokens,
        outputTokens: 1,
        cachedTokens: 0,
        reasoningTokens: 0,
      };
      generations.set(body.generationId, receipt);
      return done(200, receipt);
    }
    return done(404);
  }

  async function beforeCompletion(res, body, lastUser) {
    const decision = decide(body, lastUser);
    if (decision === false) {
      sendJson(res, 409, {});
      return false;
    }
    if (decision?.call?.name === "ocw_subagent_send") {
      // An instruction committed before admission would belong to the
      // current input. Queue this one for a new ordinal behind two live calls.
      const status = await signal(res, proof.id, "overlap", (code) => code);
      if (status !== 200) {
        if (!res.destroyed) sendJson(res, 409, {});
        return false;
      }
    }
    if (decision && !decision.lane) return decision;
    const lane = decision?.lane ?? HOLD.exec(lastUser)?.[1];
    if (!lane || !ID.test(lane) || (!decision && body.messages?.at(-1)?.role !== "user")) return true;
    return (await waitForRelease(res, lane, !!decision)) && (decision ?? true);
  }

  async function waitForRelease(res, lane, observed) {
    if (held.has(lane) || held.size >= MAX_LANES) {
      sendJson(res, 409, {});
      return false;
    }
    arrived++;
    const ready = await new Promise((resolve) => {
      let finished = false;
      const end = (event) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        held.delete(lane);
        res.off("close", stop);
        if (event === "abort") aborted++;
        if (observed) record(event, lane);
        changed();
        resolve(event === "release");
      };
      const stop = () => end("abort");
      const timer = setTimeout(() => {
        end("expired");
        res.destroy();
      }, 90000).unref();
      res.once("close", stop);
      held.set(lane, () => end("release"));
      if (observed) record("start", lane);
      changed();
    });
    if (ready)
      res.once("finish", () => {
        settled++;
        changed();
      });
    return ready;
  }
  return { handleFakeBackground, beforeCompletion };
}
