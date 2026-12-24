import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_ANTIGRAVITY_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_SECTIONS,
  t3AcpInstructionBlockDigest,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("deduplicates identical ACP instruction blocks by digest and reinjects when instruction text changes", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
      toolExposure: "deferred-proxy",
    } as const;
    const v1Wrapped = t3AcpPromptWithInstructions({
      prompt: "First turn.",
      state,
      orchestrationInstructions: "Rule v1.",
    });
    const v1Digest = t3AcpInstructionBlockDigest(
      v1Wrapped.slice(0, v1Wrapped.indexOf("\n\n<user_request>\n")),
    );
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Continue work.",
        state,
        orchestrationInstructions: "Rule v1.",
        previousDigest: v1Digest,
      }),
      "Continue work.",
    );

    const updated = t3AcpPromptWithInstructions({
      prompt: "Continue work.",
      state,
      orchestrationInstructions: "Rule v2.",
      previousDigest: v1Digest,
    });
    assert.include(updated, "<t3_code_instructions>");
    assert.include(updated, "Rule v2.");
    assert.include(updated, "<user_request>\nContinue work.\n</user_request>");

    const planMode = t3AcpPromptWithInstructions({
      prompt: "Plan it.",
      state: { ...state, interactionMode: "plan" },
      orchestrationInstructions: "Rule v1.",
      previousDigest: v1Digest,
    });
    assert.include(planMode, "T3 Code interaction mode: Plan");
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});

describe("T3 orchestration instructions", () => {
  it("tailors Antigravity ACP subagent guidance to native invoke_subagent without changing Claude/Codex defaults", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;

    const defaultPrompt = t3AcpPromptWithInstructions({ prompt: "Inspect the repo.", state });
    const defaultProxyPrompt = t3AcpPromptWithInstructions({
      prompt: "Inspect the repo.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    const antigravityPrompt = t3AcpPromptWithInstructions({
      prompt: "Inspect the repo.",
      state: { ...state, toolExposure: "deferred-proxy" },
      orchestrationInstructions: T3_CODE_ANTIGRAVITY_ORCHESTRATION_INSTRUCTIONS,
    });

    assert.include(antigravityPrompt, "`mcp_t3-code_`");
    assert.include(antigravityPrompt, "`mcp_t3-code_delegate_task`");
    assert.include(antigravityPrompt, "`mcp_t3-code_tool_search`");
    assert.include(antigravityPrompt, "`mcp_t3-code_tool_call`");
    assert.include(antigravityPrompt, "pass the unprefixed name in `mcp_t3-code_tool_call`");
    assert.include(antigravityPrompt, "`invoke_subagent`");
    assert.include(antigravityPrompt, "asynchronously in the background");
    assert.include(antigravityPrompt, '`isolation:"worktree"`');
    assert.include(antigravityPrompt, "`delegate_task`");
    assert.notInclude(antigravityPrompt, "`run_in_background:false`");
    assert.notInclude(antigravityPrompt, "never a background `Agent`");
    assert.notInclude(antigravityPrompt, "`spawn_agent`");

    assert.include(defaultPrompt, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(defaultPrompt, "`run_in_background:false`");
    assert.include(defaultPrompt, "never a background `Agent`");
    assert.notInclude(defaultPrompt, "`invoke_subagent`");
    assert.notInclude(defaultPrompt, "`mcp_t3-code_`");
    assert.notInclude(defaultProxyPrompt, "`mcp_t3-code_`");
    assert.notInclude(T3_CODE_ORCHESTRATION_SECTIONS.join("\n\n"), "`invoke_subagent`");
    assert.notInclude(T3_CODE_ORCHESTRATION_SECTIONS.join("\n\n"), "`mcp_t3-code_`");
    assert.equal(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      `\n\n${T3_CODE_ORCHESTRATION_SECTIONS.join("\n\n")}\n`,
    );
  });

  it("lets standing project or board-dispatch rules and tool refusals count as the user's ask for t3_thread_launch while keeping the subagent guard", () => {
    for (const instructions of [
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      T3_CODE_ANTIGRAVITY_ORCHESTRATION_INSTRUCTIONS,
    ]) {
      assert.include(
        instructions,
        "`t3_thread_launch` and `create_threads` make new top-level threads, only when the user asks (directly, in standing project or board-dispatch rules, or via a T3 tool refusal naming `t3_thread_launch`).",
      );
      assert.include(instructions, '"Subagent", "delegate", and "parallel" never mean one.');
    }
  });
});
