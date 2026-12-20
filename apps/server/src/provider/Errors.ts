import { missingWorkspaceMessage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class ProviderInstanceNotFoundError extends Schema.TaggedError<ProviderInstanceNotFoundError>()(
  "ProviderInstanceNotFoundError",
  {
    instanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No provider instance bound to id '${this.instanceId}'`;
  }
}

export { ProviderDriverError } from "@t3tools/provider-core/server/errors";

export class ProviderWorkspaceMissingError extends Schema.TaggedError<ProviderWorkspaceMissingError>()(
  "ProviderWorkspaceMissingError",
  {
    threadId: Schema.String,
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return missingWorkspaceMessage(this.cwd);
  }
}

export class ProviderSessionHeldElsewhereError extends Schema.TaggedError<ProviderSessionHeldElsewhereError>()(
  "ProviderSessionHeldElsewhereError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return "This conversation is open in Claude Remote Control. Close its terminal tab to continue it here.";
  }
}
