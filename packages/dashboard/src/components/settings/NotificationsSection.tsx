import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";
import { EMAIL_TEMPLATES, type EmailTemplate, type FormDetail, type RecipientDelivery, type RecipientRule, type SettingsPatch } from "../../lib/api";
import { submissionsQuery, useEmails, useMe } from "../../lib/queries";
import { RecipientPicker } from "../app/RecipientPicker";
import { ProTag, ToggleRow } from "../app/Status";
import { Input, Textarea } from "../ui/input";
import { Field, Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { FormSection, HALF, NO_AUTOFIX, SaveButton, SubHeading, fieldError, useDraft, useSave } from "./shared";
import { CustomTemplateEditor, STARTER_TEMPLATE } from "./CustomTemplateEditor";
import { RecipientRules, conditionComplete, type RuleDraft } from "./RecipientRules";

const TEMPLATE: Record<EmailTemplate, { name: string; text: string }> = {
  table: { name: "Table", text: "Field names and values side by side." },
  minimal: { name: "Minimal", text: "Each value under its field name." },
  compact: { name: "Compact", text: "Small, tight rows for long forms." },
  plain: { name: "Plain text", text: "No formatting. Good for filters and help desks." },
  custom: { name: "Custom HTML", text: "Your own HTML with tokens. Our footer is always added at the end." },
};
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00 UTC`;
const ruleKey = (r: RuleDraft | undefined) => JSON.stringify(r ? [r.frequency, r.condition] : ["instant", null]);
const INTRO_MAX = 500;
const TOKEN_HINT = (
  <>
    Add a value from the submission with <code className="font-mono text-[12px] text-mist">{"{field:name}"}</code>.
  </>
);

const sameSet = (a: string[], b: string[]) => a.slice().sort().join() === b.slice().sort().join();

export function NotificationsSection({ form, icon }: { form: FormDetail; icon: ReactNode }) {
  const me = useMe();
  const emails = useEmails();
  const save = useSave(form, "Notifications");
  const limits = me.data?.features.notifications;
  const s = form.settings;
  const initial = () => ({
    ids: form.recipients.map((r) => r.id),
    roles: Object.fromEntries(form.recipients.map((r) => [r.id, r.delivery])) as Record<string, RecipientDelivery>,
    subject: s.defaultSubject ?? "",
    fromName: s.fromName ?? "",
    replyTo: s.replyTo ?? "",
    intro: s.introText ?? "",
    template: s.emailTemplate,
    grouping: s.emailGrouping,
    visitorIp: s.showVisitorIp,
    allowCc: s.allowCcField,
    rules: Object.fromEntries(form.recipients.map((r) => [r.id, { condition: r.condition, frequency: r.frequency }])) as Record<string, RuleDraft>,
    digestHour: s.digestHour,
    html: s.emailTemplateHtml ?? "",
    showEmpty: s.emailShowEmpty,
    context: s.emailContext,
  });
  const i = initial();
  const [d, set, sent] = useDraft(i);
  // A single recipient is always To (the role picker only shows from two up).
  const pick = (r: RecipientDelivery, x: typeof d) => x.ids.filter((id) => (x.ids.length > 1 ? (x.roles[id] ?? "to") : "to") === r);
  const rolesChanged = !sameSet(pick("cc", d), pick("cc", i)) || !sameSet(pick("bcc", d), pick("bcc", i));
  const noTo = d.ids.length > 0 && pick("to", d).length === 0;
  // A condition needs at least two recipients to mean anything (with one, the fallback sends it everything).
  const showConditions = !!limits?.routingRules && d.ids.length > 1;
  const showDigest = !!limits?.dailyDigest;
  const ruleFor = (id: string): RuleDraft => {
    const r = d.rules[id] ?? { condition: null, frequency: "instant" };
    return showConditions ? r : { ...r, condition: null };
  };
  const rulesChanged = d.ids.some((id) => ruleKey(ruleFor(id)) !== ruleKey(i.rules[id]));
  const rulesIncomplete = d.ids.some((id) => !conditionComplete(ruleFor(id).condition));
  const anyDaily = d.ids.some((id) => ruleFor(id).frequency === "daily");

  // Field names seen in recent submissions, for the condition editor and the template preview.
  const recent = useInfiniteQuery(submissionsQuery(form.id, "inbox"));
  const fieldNames = useMemo(() => {
    const names = new Set<string>();
    for (const p of recent.data?.pages ?? []) for (const it of p.items) for (const [k] of it.fields) names.add(k);
    return [...names].slice(0, 50);
  }, [recent.data]);
  const emailById = new Map((emails.data?.emails ?? []).map((e) => [e.id, e.email]));
  for (const r of form.recipients) if (!emailById.has(r.id)) emailById.set(r.id, r.email);

  const patch = (): SettingsPatch => {
    const p: SettingsPatch = {};
    if (!sameSet(d.ids, i.ids)) p.recipientIds = d.ids;
    if (limits?.ccBcc && (rolesChanged || p.recipientIds)) {
      p.ccIds = pick("cc", d);
      p.bccIds = pick("bcc", d);
    }
    if (d.subject !== i.subject) p.defaultSubject = d.subject.trim() || null;
    if (d.fromName !== i.fromName) p.fromName = d.fromName.trim() || null;
    if (d.replyTo !== i.replyTo) p.replyTo = d.replyTo.trim() || null;
    if (d.intro !== i.intro) p.introText = d.intro.trim() || null;
    if (d.template !== i.template) p.emailTemplate = d.template;
    if (d.grouping !== i.grouping) p.emailGrouping = d.grouping;
    if (d.visitorIp !== i.visitorIp) p.showVisitorIp = d.visitorIp;
    if (d.allowCc !== i.allowCc) p.allowCcField = d.allowCc;
    if (rulesChanged || (p.recipientIds && (showConditions || showDigest))) {
      p.recipientRules = d.ids.map((id): RecipientRule => ({ id, ...ruleFor(id) }));
    }
    if (d.digestHour !== i.digestHour) p.digestHour = d.digestHour;
    if (d.html !== i.html) p.emailTemplateHtml = d.html.trim() || null;
    if (d.showEmpty !== i.showEmpty) p.emailShowEmpty = d.showEmpty;
    if (d.context !== i.context) p.emailContext = d.context;
    return p;
  };
  const dirty = Object.keys(patch()).length > 0;
  const allowedTemplates = limits?.templates ?? EMAIL_TEMPLATES;

  return (
    <FormSection
      id="notifications"
      icon={icon}
      title="Email notifications"
      description="Who gets an email for each submission, and how it looks in their inbox. Spam is never emailed."
      onSubmit={() => save.mutate(patch(), sent())}
      footer={<SaveButton pending={save.isPending} dirty={dirty && !noTo && !rulesIncomplete} />}
    >
      <RecipientPicker
        emails={emails.data?.emails ?? []}
        loading={emails.isLoading}
        value={d.ids}
        onChange={(v) => set("ids", v)}
        limit={me.data?.plan.recipientsPerForm ?? 1}
        idPrefix="s-rcpt"
        error={noTo ? "Keep at least one address on To." : (fieldError(save, "recipientIds") ?? fieldError(save, "ccIds") ?? fieldError(save, "bccIds"))}
        delivery={limits?.ccBcc === false ? undefined : d.roles}
        onDeliveryChange={(id, r) => set("roles", { ...d.roles, [id]: r })}
      />
      <RecipientRules
        rows={d.ids.map((id) => ({ id, email: emailById.get(id) ?? id }))}
        rules={Object.fromEntries(d.ids.map((id) => [id, ruleFor(id)]))}
        onChange={(id, r) => set("rules", { ...d.rules, [id]: r })}
        fieldNames={fieldNames}
        showConditions={showConditions}
        showDigest={showDigest}
        error={fieldError(save, "recipientRules") ?? (rulesIncomplete ? "Finish or remove each condition before you save." : null)}
      />
      {showDigest && anyDaily && (
        <div className={HALF}>
          <div>
            <Label htmlFor="s-digest-hour">Daily digest time</Label>
            <Select value={String(d.digestHour)} onValueChange={(v) => set("digestHour", Number(v))}>
              <SelectTrigger id="s-digest-hour" className="w-full" aria-describedby="s-digest-hour-hint">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HOURS.map((h) => (
                  <SelectItem key={h} value={String(h)}>
                    {hourLabel(h)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id="s-digest-hour-hint" className="mt-1.5 text-[12.5px] text-fog">
              Each digest lists the submissions since the last one. No submissions, no email.
            </p>
            {fieldError(save, "digestHour") && (
              <p role="alert" className="mt-1.5 text-[12.5px] font-[510] text-soft-red">
                {fieldError(save, "digestHour")}
              </p>
            )}
          </div>
        </div>
      )}
      <Field id="s-subject" label="Subject" hint={<>Used when the form has no subject field. {TOKEN_HINT}</>} error={fieldError(save, "defaultSubject")}>
        <Input id="s-subject" value={d.subject} onChange={(e) => set("subject", e.target.value)} maxLength={200} autoComplete="off" enterKeyHint="done" placeholder={`New submission: ${form.name}`} />
      </Field>
      <div className={HALF}>
        <Field id="s-from" label="From name" hint="Shown as the sender name. The address is always ours." error={fieldError(save, "fromName")}>
          <Input id="s-from" value={d.fromName} onChange={(e) => set("fromName", e.target.value)} maxLength={80} autoComplete="off" enterKeyHint="done" placeholder={`${form.name} via WebfreeForm`} />
        </Field>
        <Field id="s-replyto" label="Reply-to address" hint="Where replies go. Leave empty to reply to the sender's email." error={fieldError(save, "replyTo")}>
          <Input
            id="s-replyto"
            type="email"
            inputMode="email"
            autoComplete="off"
            enterKeyHint="done"
            {...NO_AUTOFIX}
            value={d.replyTo}
            onChange={(e) => set("replyTo", e.target.value)}
            maxLength={254}
            placeholder="Sender's email"
          />
        </Field>
      </div>

      <SubHeading>Email content</SubHeading>
      <Field
        id="s-intro"
        label="Intro text"
        hint={<>A short note above the fields. Plain text. {TOKEN_HINT}</>}
        error={fieldError(save, "introText")}
        aside={limits && !limits.introText ? <ProTag /> : <span className="text-[12px] text-ash tabular-nums">{d.intro.length}/{INTRO_MAX}</span>}
      >
        <Textarea
          id="s-intro"
          value={d.intro}
          onChange={(e) => set("intro", e.target.value)}
          maxLength={INTRO_MAX}
          rows={3}
          disabled={limits ? !limits.introText : false}
          placeholder="New message from {field:name}"
          aria-describedby="s-intro-hint"
        />
      </Field>
      <div className={HALF}>
        <div>
          <Label htmlFor="s-template">Template</Label>
          <Select
            value={d.template}
            onValueChange={(v) => {
              set("template", v as EmailTemplate);
              // A starting point instead of an empty editor (and a save error) the first time.
              if (v === "custom" && !d.html.trim()) set("html", STARTER_TEMPLATE);
            }}
          >
            <SelectTrigger id="s-template" className="w-full" aria-describedby="s-template-hint">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {EMAIL_TEMPLATES.map((t) => (
                <SelectItem key={t} value={t} disabled={!allowedTemplates.includes(t)}>
                  {TEMPLATE[t].name}
                  {!allowedTemplates.includes(t) && <ProTag className="ml-1" />}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id="s-template-hint" className="mt-1.5 text-[12.5px] text-fog">
            {TEMPLATE[d.template].text}
          </p>
          {fieldError(save, "emailTemplate") && (
            <p role="alert" className="mt-1.5 text-[12.5px] font-[510] text-soft-red">
              {fieldError(save, "emailTemplate")}
            </p>
          )}
        </div>
      </div>
      {d.template === "custom" && (
        <CustomTemplateEditor
          value={d.html}
          onChange={(v) => set("html", v)}
          fieldNames={fieldNames}
          formName={form.name}
          error={fieldError(save, "emailTemplateHtml")}
          disabled={limits ? !limits.customTemplate : false}
        />
      )}
      <ToggleRow
        id="s-grouping"
        label="Group emails in one thread"
        description="Keeps this form's emails together in your inbox. Off: every submission starts a new thread."
        badge={limits && !limits.emailGrouping ? <ProTag /> : undefined}
        note={fieldError(save, "emailGrouping") ?? undefined}
        control={
          <Switch
            id="s-grouping"
            checked={d.grouping}
            onCheckedChange={(v) => set("grouping", v)}
            disabled={limits ? !limits.emailGrouping && !d.grouping : false}
            aria-describedby="s-grouping-desc"
          />
        }
      />
      <ToggleRow
        id="s-show-empty"
        label="Show empty fields in emails"
        description="Off: fields the sender left blank are left out of the email. The dashboard always shows every field."
        note={fieldError(save, "emailShowEmpty") ?? undefined}
        control={<Switch id="s-show-empty" checked={d.showEmpty} onCheckedChange={(v) => set("showEmpty", v)} aria-describedby="s-show-empty-desc" />}
      />
      <ToggleRow
        id="s-context"
        label="Show where it was sent from"
        description="Adds the site or page address, and the referrer and UTM tags when known, in small print under the fields."
        note={fieldError(save, "emailContext") ?? undefined}
        control={<Switch id="s-context" checked={d.context} onCheckedChange={(v) => set("context", v)} aria-describedby="s-context-desc" />}
      />
      <ToggleRow
        id="s-ip"
        label="Show visitor IP"
        description="Adds the sender's IP address to the email and the submission. Off by default for privacy."
        badge={limits && !limits.visitorIp ? <ProTag /> : undefined}
        note={fieldError(save, "showVisitorIp") ?? undefined}
        control={
          <Switch
            id="s-ip"
            checked={d.visitorIp}
            onCheckedChange={(v) => set("visitorIp", v)}
            disabled={limits ? !limits.visitorIp && !d.visitorIp : false}
            aria-describedby="s-ip-desc"
          />
        }
      />
      <ToggleRow
        id="s-ccfield"
        label={
          <>
            Allow the <code className="font-mono text-[12.5px]">ccemail</code> field
          </>
        }
        description="Lets your form copy a submission to another of your verified linked emails. Any other address is ignored."
        badge={limits && !limits.ccBcc ? <ProTag /> : undefined}
        note={fieldError(save, "allowCcField") ?? undefined}
        control={
          <Switch
            id="s-ccfield"
            checked={d.allowCc}
            onCheckedChange={(v) => set("allowCc", v)}
            disabled={limits ? !limits.ccBcc && !d.allowCc : false}
            aria-describedby="s-ccfield-desc"
          />
        }
      />
    </FormSection>
  );
}
