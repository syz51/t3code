import { expect, it } from "@effect/vitest";
import { Tool } from "effect/ai";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("describes t3_background_wait's taskIds key and immediate non-blocking return", () => {
  const tool = OrchestratorToolkit.tools.t3_background_wait;
  const description = tool.description ?? "";
  expect(description).toContain('`taskIds: ["<id>"]`');
  expect(description).toContain("Returns at once");
  expect(description).toContain("`matched`");
  expect(description).toContain("end your turn");
  const schema = Tool.getJsonSchema(tool) as {
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required?: ReadonlyArray<string>;
  };
  expect(schema.required).toContain("taskIds");
  expect(schema.properties).not.toHaveProperty("taskId");
});
