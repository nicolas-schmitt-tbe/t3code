import { DEFAULT_ISSUE_WORK_PROMPT } from "@t3tools/client-runtime/issue-agent-tasks";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function IssueWorkPromptSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const edited = useRef(false);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["issueWorkPrompt"]);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["issueWorkPrompt"]}
      {...searchableSetting("issue-work-prompt")}
      description={gt`Use {issue} for the linked issue ID, {title}, {url} or {description}. Leave blank for the default prompt.`}
      resetAction={
        mixed || settings.issueWorkPrompt !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset issue prompt`}
            onClick={() => updateSettings({ issueWorkPrompt: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${mixed}:${settings.issueWorkPrompt}`}
          aria-label={gt`Work on issue prompt`}
          onChange={() => {
            edited.current = true;
          }}
          rows={4}
          defaultValue={mixed ? "" : settings.issueWorkPrompt}
          placeholder={
            mixed
              ? gt`Mixed. Enter instructions to apply to all selected targets.`
              : DEFAULT_ISSUE_WORK_PROMPT
          }
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.issueWorkPrompt))
              updateSettings({ issueWorkPrompt: value });
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}
