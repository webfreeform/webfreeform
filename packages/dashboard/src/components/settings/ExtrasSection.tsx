import type { ReactNode } from "react";
import type { FormDetail, SettingsPatch } from "../../lib/api";
import { useMe } from "../../lib/queries";
import { ComingSoon, ProTag, ToggleRow } from "../app/Status";
import { Switch } from "../ui/switch";
import { FormSection, SaveButton, fieldError, useDraft, useSave } from "./shared";

const MB = 1024 * 1024;

/** Per-form switches for optional submit fields: file uploads and the `webhook` field. */
export function ExtrasSection({ form, icon }: { form: FormDetail; icon: ReactNode }) {
  const me = useMe();
  const save = useSave(form, "Files and fields");
  const uploads = me.data?.features.uploads;
  const webhookAllowed = me.data?.features.integrations.webhookField ?? true;
  const uploadsReady = me.data?.availability.uploads ?? true;
  const uploadsAllowed = uploads ? uploads.enabled : true;
  const initial = () => ({ uploads: form.settings.uploadsEnabled, webhook: form.settings.allowWebhookField });
  const i = initial();
  const [d, set, sent] = useDraft(i);
  const patch = (): SettingsPatch => ({
    ...(d.uploads !== i.uploads ? { uploadsEnabled: d.uploads } : {}),
    ...(d.webhook !== i.webhook ? { allowWebhookField: d.webhook } : {}),
  });
  const dirty = Object.keys(patch()).length > 0;
  const files = uploads?.maxFilesPerSubmission ?? 5;
  const size = Math.round((uploads?.maxBytesPerSubmission ?? 10 * MB) / MB);

  return (
    <FormSection
      id="fields"
      icon={icon}
      title="Files and fields"
      description="Optional fields your form can send. Both are off until you switch them on."
      onSubmit={() => save.mutate(patch(), sent())}
      footer={<SaveButton pending={save.isPending} dirty={dirty} />}
    >
      <ToggleRow
        id="s-uploads"
        label="Accept file uploads"
        description={`Up to ${files} files and ${size} MB in total per submission. Files are deleted with their submission.`}
        badge={!uploadsReady ? <ComingSoon /> : !uploadsAllowed ? <ProTag /> : undefined}
        note={fieldError(save, "uploadsEnabled") ?? undefined}
        control={
          <Switch
            id="s-uploads"
            checked={d.uploads}
            onCheckedChange={(v) => set("uploads", v)}
            disabled={!d.uploads && (!uploadsReady || !uploadsAllowed)}
            aria-describedby="s-uploads-desc"
          />
        }
      />
      <ToggleRow
        id="s-webhookfield"
        label={
          <>
            Allow the <code className="font-mono text-[12.5px]">webhook</code> field
          </>
        }
        description="Lets a submission pick one of this form's webhooks by its URL. Any other URL is ignored."
        badge={!webhookAllowed ? <ProTag /> : undefined}
        note={fieldError(save, "allowWebhookField") ?? undefined}
        control={
          <Switch
            id="s-webhookfield"
            checked={d.webhook}
            onCheckedChange={(v) => set("webhook", v)}
            disabled={!d.webhook && !webhookAllowed}
            aria-describedby="s-webhookfield-desc"
          />
        }
      />
    </FormSection>
  );
}
