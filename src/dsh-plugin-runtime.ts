export const DSH_PLUGIN_RUNTIME = String.raw`const DEFAULT_BUILTINS = ["session-start", "stop", "post-tool-use", "prompt-submit"];
const DEFAULT_TIMEOUT_SECONDS = { "session-start": 15, stop: 15, "prompt-submit": 10, "post-tool-use": 10 };
const STDOUT_LIMIT = 1024 * 1024;
const STDERR_LIMIT = 64 * 1024;
const TEAM_HOOKS_CAP_MS = 600000;
const TIMER_MAX_MS = 2147483647;

const objectOf = (value) => value !== null && typeof value === "object" ? value : undefined;
const nonEmptyString = (value) => typeof value === "string" && value.length > 0 ? value : undefined;
const isAbsolutePath = (value) => typeof value === "string" && value.length > 0 && path.isAbsolute(value);

export function apply(ctx, config) {
  try {
    const cfg = objectOf(config) || {};
    const ENTRY = nonEmptyString(cfg.entry);
    const builtins = new Set(Array.isArray(cfg.builtins) ? cfg.builtins.filter((name) => typeof name === "string") : DEFAULT_BUILTINS);
    const timeouts = objectOf(cfg.timeouts) || {};

    const isEnabled = (name) => ENTRY !== undefined && builtins.has(name);
    const timeoutMs = (event) => {
      const fallback = DEFAULT_TIMEOUT_SECONDS[event] || 10;
      const seconds = timeouts[event];
      const value = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
      return Math.min(TIMER_MAX_MS, Math.max(1, Math.round(value * 1000)));
    };

    const sessionOf = (agent, exec) => {
      const direct = objectOf(agent) && objectOf(agent.session);
      const nested = objectOf(exec) && objectOf(exec.agent) && objectOf(exec.agent.session);
      return direct || nested || undefined;
    };
    const sessionIdOf = (agent, exec) => {
      const session = sessionOf(agent, exec);
      return session ? nonEmptyString(session.id) : undefined;
    };
    const transcriptOf = (agent, exec) => {
      const session = sessionOf(agent, exec);
      if (!session) return "";
      const header = objectOf(session.header);
      const candidates = [session.transcriptPath, header && header.transcriptPath, session.logPath];
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.length > 0) return candidate;
      }
      return "";
    };
    const cwdOf = (agent, exec) => {
      const session = sessionOf(agent, exec);
      if (session) {
        try {
          const service = typeof ctx.get === "function" ? ctx.get("workingDirectory") : undefined;
          const value = service && typeof service.get === "function" ? service.get(session) : undefined;
          if (isAbsolutePath(value)) return value;
        } catch {}
      }
      const host = objectOf(exec);
      const hostCwd = host && objectOf(host.host) ? host.host.cwd : undefined;
      if (isAbsolutePath(hostCwd)) return hostCwd;
      const header = session ? objectOf(session.header) : undefined;
      const headerCwd = header ? header.cwd : undefined;
      if (isAbsolutePath(headerCwd)) return headerCwd;
      return process.cwd();
    };
    const basePayload = (agent, exec) => {
      const payload = { cwd: cwdOf(agent, exec), transcript_path: transcriptOf(agent, exec) };
      const sessionId = sessionIdOf(agent, exec);
      if (sessionId !== undefined) payload.session_id = sessionId;
      return payload;
    };

    const userMessage = (text) => {
      const block = Object.freeze({ type: "text", text });
      const content = Object.freeze([block]);
      const source = Object.freeze({ kind: "teamai-hooks" });
      return Object.freeze({ id: randomUUID(), role: "user", content, source });
    };

    const runChild = (args, payload, limitMs) => new Promise((resolve) => {
      if (ENTRY === undefined) return resolve(null);
      let child;
      let timer;
      let settled = false;
      let outBytes = 0;
      let errBytes = 0;
      const out = [];
      const onError = () => finish(null);
      const onClose = (code) => {
        if (code !== 0) return finish(null);
        finish({ code, stdout: Buffer.concat(out).toString("utf8") });
      };
      const onStdout = (chunk) => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        outBytes += buffer.length;
        if (outBytes > STDOUT_LIMIT) {
          try { if (child.pid !== undefined) child.kill(); } catch {}
          return finish(null);
        }
        out.push(buffer);
      };
      const onStderr = (chunk) => {
        if (settled || errBytes > STDERR_LIMIT) return;
        errBytes += Buffer.isBuffer(chunk) ? chunk.length : String(chunk).length;
      };
      function finish(value) {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        try {
          if (child) {
            child.removeListener("error", onError);
            child.removeListener("close", onClose);
            if (child.stdout) child.stdout.removeListener("data", onStdout);
            if (child.stderr) child.stderr.removeListener("data", onStderr);
          }
        } catch {}
        try {
          if (child) {
            if (child.stdout) child.stdout.destroy();
            if (child.stderr) child.stderr.destroy();
            if (child.stdin) child.stdin.destroy();
          }
        } catch {}
        resolve(value);
      }
      try {
        child = spawn(process.execPath, [ENTRY, "hook-dispatch", ...args], {
          cwd: typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd(),
          shell: false,
          windowsHide: true,
          env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: "1" }),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        return resolve(null);
      }
      timer = setTimeout(() => {
        try { if (child.pid !== undefined) child.kill(); } catch {}
        finish(null);
      }, Math.min(TIMER_MAX_MS, Math.max(1, limitMs)));
      child.once("error", onError);
      child.once("close", onClose);
      if (child.stdout) child.stdout.on("data", onStdout);
      if (child.stderr) child.stderr.on("data", onStderr);
      if (child.stdin) child.stdin.on("error", () => {});
      try {
        if (child.stdin) child.stdin.end(JSON.stringify(payload));
      } catch {
        try { if (child.pid !== undefined) child.kill(); } catch {}
        finish(null);
      }
    });

    const dispatch = async (event, payload, extra, limitMs) => {
      try {
        return await runChild([event, "--tool", "dsh", ...(extra || [])], payload, limitMs);
      } catch {
        return null;
      }
    };
    const jsonValues = (text) => {
      try {
        return [JSON.parse(text)];
      } catch {}
      const values = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          values.push(JSON.parse(trimmed));
        } catch {
          return undefined;
        }
      }
      return values.length > 0 ? values : undefined;
    };
    const parseReply = (run) => {
      if (!run) return undefined;
      const text = run.stdout.trim();
      if (!text) return undefined;
      const values = jsonValues(text);
      if (!values) return undefined;
      const objects = [];
      for (const value of values) {
        const obj = objectOf(value);
        if (obj && !Array.isArray(value)) objects.push(obj);
      }
      if (objects.length === 0) return undefined;
      if (objects.length === 1) return objects[0];
      let block;
      const contexts = [];
      const teamContexts = [];
      for (const obj of objects) {
        const reason = blockReasonOf(obj);
        if (block === undefined && reason !== undefined) block = reason;
        const context = contextOfReply(obj);
        if (context !== undefined) contexts.push(context);
        if (typeof obj.context === "string" && obj.context.trim().length > 0) teamContexts.push(obj.context);
      }
      const reply = {};
      if (block !== undefined) reply.block = block;
      if (teamContexts.length > 0) reply.context = teamContexts.join("\n");
      if (contexts.length > 0) {
        const firstSpecific = objectOf(objects[0].hookSpecificOutput);
        reply.hookSpecificOutput = {
          hookEventName: firstSpecific && typeof firstSpecific.hookEventName === "string" ? firstSpecific.hookEventName : "SessionStart",
          additionalContext: contexts.join("\n"),
        };
      }
      return reply;
    };
    const contextOfReply = (reply) => {
      const obj = objectOf(reply);
      if (!obj) return undefined;
      const specific = objectOf(obj.hookSpecificOutput);
      const candidate = specific && typeof specific.additionalContext === "string"
        ? specific.additionalContext
        : typeof obj.additionalContext === "string" ? obj.additionalContext : undefined;
      return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : undefined;
    };
    const contextOfBuiltin = (run) => {
      if (!run) return undefined;
      const text = run.stdout.trim();
      if (!text) return undefined;
      const values = jsonValues(text);
      if (values) {
        const parts = [];
        for (const value of values) {
          if (typeof value === "string") {
            if (value.trim().length > 0) parts.push(value);
            continue;
          }
          const obj = objectOf(value);
          if (obj && !Array.isArray(value)) {
            const context = contextOfReply(obj);
            if (context !== undefined) parts.push(context);
          }
        }
        return parts.length > 0 ? parts.join("\n") : undefined;
      }
      return text.startsWith("{") || text.startsWith("[") ? undefined : text;
    };
    const contextOfTeam = (reply) => {
      const obj = objectOf(reply);
      return obj && typeof obj.context === "string" && obj.context.trim().length > 0 ? obj.context : undefined;
    };
    const blockReasonOf = (reply) => {
      const obj = objectOf(reply);
      if (!obj) return undefined;
      if (obj.block === true) return "Blocked by teamai hook";
      if (typeof obj.block === "string" && obj.block.trim().length > 0) return obj.block;
      const specific = objectOf(obj.hookSpecificOutput);
      const denied = obj.decision === "block" || obj.decision === "deny" || (specific && specific.permissionDecision === "deny");
      if (!denied) return undefined;
      const candidate = specific && typeof specific.permissionDecisionReason === "string"
        ? specific.permissionDecisionReason
        : typeof obj.reason === "string" ? obj.reason : undefined;
      return typeof candidate === "string" && candidate.length > 0 ? candidate : "Blocked by teamai hook";
    };
    const stopReasonOf = (reply) => {
      const obj = objectOf(reply);
      if (!obj) return undefined;
      const specific = objectOf(obj.hookSpecificOutput);
      if (obj.decision === "block" || obj.decision === "deny" || typeof obj.block === "string" || obj.block === true || (specific && specific.permissionDecision === "deny")) {
        return blockReasonOf(obj);
      }
      if (specific && typeof specific.additionalContext === "string" && specific.additionalContext.trim().length > 0) return specific.additionalContext;
      if (typeof obj.additionalContext === "string" && obj.additionalContext.trim().length > 0) return obj.additionalContext;
      return undefined;
    };

    const teamCache = { key: "", value: null };
    const readTeamHooks = () => {
      try {
        const stat = fs.statSync(TEAM_HOOKS_FILE);
        const key = String(stat.mtimeMs) + ":" + String(stat.size);
        if (teamCache.key === key) return teamCache.value;
        let value = {};
        try {
          const parsed = JSON.parse(fs.readFileSync(TEAM_HOOKS_FILE, "utf8"));
          const hooks = objectOf(parsed) ? objectOf(parsed.hooks) : undefined;
          if (hooks) value = hooks;
        } catch {}
        teamCache.key = key;
        teamCache.value = value;
        return value;
      } catch {
        teamCache.key = "";
        teamCache.value = null;
        return null;
      }
    };
    const teamEntries = (event) => {
      const hooks = readTeamHooks();
      const entries = hooks && Array.isArray(hooks[event]) ? hooks[event] : [];
      return entries.filter((entry) => objectOf(entry) && Array.isArray(entry.hooks) && entry.hooks.length > 0);
    };
    const teamTimeoutMs = (entries) => {
      let seconds = 0;
      for (const entry of entries) {
        for (const hook of entry.hooks) {
          const value = objectOf(hook) && typeof hook.timeout === "number" && Number.isFinite(hook.timeout) && hook.timeout > 0 ? hook.timeout : 60;
          if (value > seconds) seconds = value;
        }
      }
      return Math.min(TEAM_HOOKS_CAP_MS, Math.max(1000, Math.round(seconds * 1000) + 500));
    };
    const runTeam = async (event, payload, entries) => parseReply(await dispatch(event, payload, ["--team-hooks"], teamTimeoutMs(entries)));

    const on = (event, handler) => {
      try { ctx.on(event, handler); } catch {}
    };

    const textOfContent = (content) => Array.isArray(content)
      ? content
        .filter((part) => objectOf(part) && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
      : undefined;
    const toolPayloadOf = (exec, result) => {
      const obj = objectOf(exec);
      const agent = obj ? objectOf(obj.agent) : undefined;
      const payload = basePayload(agent, obj);
      if (obj) {
        payload.tool_name = obj.name;
        payload.tool_input = obj.arguments === undefined ? {} : obj.arguments;
      }
      if (result !== undefined) {
        const res = objectOf(result);
        payload.tool_response = textOfContent(res ? res.content : undefined);
        payload.tool_status = res && res.isError === true ? "failure" : "success";
      }
      return payload;
    };

    on("tools/post-execute", async (exec, result, next) => {
      let nextCalled = false;
      let downstream;
      try {
        const obj = objectOf(exec);
        if (!obj || obj.parent != null) {
          nextCalled = true;
          return await next();
        }
        const entries = teamEntries("PostToolUse");
        if (ENTRY === undefined || entries.length === 0) {
          nextCalled = true;
          return await next();
        }
        const payload = toolPayloadOf(obj, result);
        const reply = await runTeam("PostToolUse", payload, entries);
        nextCalled = true;
        downstream = await next();
        if (objectOf(downstream)) {
          let decision = downstream;
          const reason = blockReasonOf(reply);
          if (reason !== undefined) {
            const feedback = Array.isArray(decision.feedback) ? decision.feedback : [];
            decision = Object.assign({}, decision, { kind: "block", feedback: [{ type: "text", text: reason }].concat(feedback) });
          }
          const context = contextOfTeam(reply);
          if (context !== undefined) {
            const contexts = Array.isArray(decision.additionalContexts) ? decision.additionalContexts : [];
            decision = Object.assign({}, decision, { additionalContexts: [userMessage(context)].concat(contexts) });
          }
          return decision;
        }
        return downstream;
      } catch {
        if (nextCalled) return downstream;
        nextCalled = true;
        return next();
      }
    });

    on("tools/pre-execute", async (exec, next) => {
      let nextCalled = false;
      let downstream;
      try {
        const obj = objectOf(exec);
        if (!obj || obj.parent != null) {
          nextCalled = true;
          return await next();
        }
        const entries = teamEntries("PreToolUse");
        if (ENTRY === undefined || entries.length === 0) {
          nextCalled = true;
          return await next();
        }
        const payload = toolPayloadOf(obj, undefined);
        const reply = await runTeam("PreToolUse", payload, entries);
        const reason = blockReasonOf(reply);
        if (reason !== undefined) return { kind: "deny", reason };
        nextCalled = true;
        downstream = await next();
        return downstream;
      } catch {
        if (nextCalled) return downstream;
        nextCalled = true;
        return next();
      }
    });

    on("tools/result", (exec, result) => {
      try {
        const obj = objectOf(exec);
        if (!obj || obj.parent != null) return undefined;
        if (!isEnabled("post-tool-use")) return undefined;
        const payload = toolPayloadOf(obj, result);
        dispatch("post-tool-use", payload, [], timeoutMs("post-tool-use")).then(() => undefined, () => undefined);
      } catch {}
      return undefined;
    });

    on("agent/turn-stopping", async (raw) => {
      try {
        const payload = objectOf(raw) || {};
        const agent = objectOf(payload.agent);
        const base = basePayload(agent, undefined);
        const jobs = [];
        if (isEnabled("stop")) jobs.push({ team: false, run: dispatch("stop", base, [], timeoutMs("stop")) });
        const entries = teamEntries("Stop");
        if (ENTRY !== undefined && entries.length > 0) jobs.push({ team: true, run: dispatch("Stop", base, ["--team-hooks"], teamTimeoutMs(entries)) });
        const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
        const reasons = [];
        for (const result of results) {
          const reply = parseReply(result.run);
          const reason = result.team ? blockReasonOf(reply) : stopReasonOf(reply);
          if (typeof reason === "string" && reason.length > 0) reasons.push(reason);
        }
        if (reasons.length > 0 && agent && typeof agent.steer === "function") agent.steer(userMessage(reasons.join("\n\n")));
      } catch {}
    });

    const promptTextOf = (messages) => {
      const parts = [];
      for (const message of messages) {
        const msg = objectOf(message);
        if (!msg || (msg.role !== undefined && msg.role !== "user") || !Array.isArray(msg.content)) continue;
        for (const part of msg.content) {
          const block = objectOf(part);
          if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
        }
      }
      return parts.join("\n");
    };

    on("agent/pre-step", async (raw, next) => {
      let nextCalled = false;
      let downstream;
      try {
        const payload = objectOf(raw) || {};
        const messages = Array.isArray(payload.messages) ? payload.messages : [];
        if (messages.length === 0) {
          nextCalled = true;
          return await next();
        }
        const entries = teamEntries("UserPromptSubmit");
        const runBuiltin = isEnabled("prompt-submit");
        const runTeam = ENTRY !== undefined && entries.length > 0;
        if (!runBuiltin && !runTeam) {
          nextCalled = true;
          return await next();
        }
        const agent = objectOf(payload.agent);
        const base = basePayload(agent, undefined);
        base.prompt = promptTextOf(messages);
        const jobs = [];
        if (runBuiltin) jobs.push({ team: false, run: dispatch("prompt-submit", base, [], timeoutMs("prompt-submit")) });
        if (runTeam) jobs.push({ team: true, run: dispatch("UserPromptSubmit", base, ["--team-hooks"], teamTimeoutMs(entries)) });
        const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
        let blocked = false;
        const parts = [];
        for (const result of results) {
          const reply = parseReply(result.run);
          if (blockReasonOf(reply) !== undefined) blocked = true;
          if (result.team) {
            const text = contextOfTeam(reply);
            if (text !== undefined) parts.push(text);
          } else {
            const text = contextOfBuiltin(result.run);
            if (text !== undefined) parts.push(text);
          }
        }
        if (blocked) return { kind: "reject" };
        nextCalled = true;
        downstream = await next();
        const context = parts.join("\n\n");
        if (context && objectOf(downstream) && downstream.kind === "enter") {
          const current = Array.isArray(downstream.messages) ? downstream.messages : [];
          return Object.assign({}, downstream, { messages: current.concat([userMessage(context)]) });
        }
        return downstream;
      } catch {
        if (nextCalled) return downstream;
        nextCalled = true;
        return next();
      }
    });

    on("agent/created", async (raw) => {
      try {
        const payload = objectOf(raw) || {};
        const agent = objectOf(payload.agent);
        const base = basePayload(agent, undefined);
        if (typeof payload.source === "string") base.source = payload.source;
        const jobs = [];
        if (isEnabled("session-start")) jobs.push({ team: false, run: dispatch("session-start", base, [], timeoutMs("session-start")) });
        const entries = teamEntries("SessionStart");
        if (ENTRY !== undefined && entries.length > 0) jobs.push({ team: true, run: dispatch("SessionStart", base, ["--team-hooks"], teamTimeoutMs(entries)) });
        const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
        const parts = [];
        for (const result of results) {
          const text = result.team ? contextOfTeam(parseReply(result.run)) : contextOfBuiltin(result.run);
          if (text !== undefined) parts.push(text);
        }
        if (parts.length > 0 && agent && typeof agent.inject === "function") agent.inject(userMessage(parts.join("\n\n")));
      } catch {}
    });
  } catch {}
}
`;
