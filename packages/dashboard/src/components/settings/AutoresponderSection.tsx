import type { ReactNode } from "react";
import type { FormDetail, SettingsPatch } from "../../lib/api";
import { useEmails, useMe } from "../../lib/queries";
import { ProTag, ToggleRow } from "../app/Status";
import { Input, Textarea } from "../ui/input";
import { Field, Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { FormSection, HALF, SaveButton, fieldError, useDraft, useSave } from "./shared";

const LIMITS = { fromName: 80, subject: 150, intro: 1000 };
const NONE = "none";

/**
 * Autoresponder: a short confirmation to the address in the form's email field. Our fixed layout with the
 * owner's subject and message only; the server enforces every guardrail (captcha, caps, no links).
 */
export function AutoresponderSection({ form, icon }: { form: FormDetail; icon: ReactNode }) {
  const me = useMe();
  const emails = useEmails();
  const save = useSave(form, "Autoresponder");
  const ar = form.settings.autoresponder;
  const limits = me.data?.features.autoresponder;
  const planCap = limits?.dailyCapPerForm ?? 100;
  const needsCaptcha = (limits?.requireCaptcha ?? true) && form.settings.captchaProvider === "none";
  const allowed = limits ? limits.enabled : true;
  const verified = (emails.data?.emails ?? []).filter((e) => e.status === "verified");

  const initial = () => ({
    enabled: ar.enabled,
    subject: ar.subject ?? "",
    intro: ar.intro ?? "",
    fromName: ar.fromName ?? "",
    replyTo: ar.replyTo ?? NONE,
    cap: ar.dailyCap ? String(ar.dailyCap) : "",
  });
  const i = initial();
  const [d, set, sent] = useDraft(i);
  const patch = (): SettingsPatch["autoresponder"] => {
    const p: NonNullable<SettingsPatch["autoresponder"]> = {};
    if (d.subject !== i.subject) p.subject = d.subject.trim() || null;
    if (d.intro !== i.intro) p.intro = d.intro.trim() || null;
    if (d.fromName !== i.fromName) p.fromName = d.fromName.trim() || null;
    if (d.replyTo !== i.replyTo) p.replyTo = d.replyTo === NONE ? null : d.replyTo;
    if (d.cap !== i.cap) p.dailyCap = d.cap.trim() ? Number(d.cap) : null;
    if (d.enabled !== i.enabled) p.enabled = d.enabled;
    return p;
  };
  const dirty = Object.keys(patch() ?? {}).length > 0;
  const err = (k: string) => fieldError(save, `autoresponder.${k}`);
  const canTurnOn = allowed && !needsCaptcha;

  return (
    <FormSection
      id="autoresponder"
      icon={icon}
      title="Autoresponder"
      badge={limits && !limits.enabled ? <ProTag /> : undefined}
      description="Send the person who filled in the form a short confirmation. It goes to the address in the form's email field."
      onSubmit={() => save.mutate({ autoresponder: patch() }, sent())}
      footer={<SaveButton pending={save.isPending} dirty={dirty} />}
    >
      <ToggleRow
        id="s-ar-on"
        label="Send an autoresponse"
        description="Only for submissions that pass the spam checks. Each address gets at most one a day from this form."
        note={
          err("enabled") ??
          (needsCaptcha && !d.enabled ? (
            <>
              Add a captcha in{" "}
              <a href="#spam" className="underline underline-offset-2 hover:text-paper">
                Spam protection
              </a>{" "}
              first. It stops bots from sending your autoresponse to strangers.
            </>
          ) : undefined)
        }
        control={
          <Switch
            id="s-ar-on"
            checked={d.enabled}
            onCheckedChange={(v) => set("enabled", v)}
            disabled={!d.enabled && !canTurnOn}
            aria-describedby="s-ar-on-desc"
          />
        }
      />
      <Field id="s-ar-subject" label="Subject" hint="Plain text, no links." error={err("subject")}>
        <Input
          id="s-ar-subject"
          value={d.subject}
          onChange={(e) => set("subject", e.target.value)}
          maxLength={LIMITS.subject}
          required={d.enabled}
          autoComplete="off"
          enterKeyHint="done"
          placeholder="Thanks, we got your message"
        />
      </Field>
      <Field
        id="s-ar-intro"
        label="Message"
        hint="Plain text, no links or HTML. We add a short footer that says why they got it and lets them block these emails."
        error={err("intro")}
        aside={<span className="text-[12px] text-ash tabular-nums">{d.intro.length}/{LIMITS.intro}</span>}
      >
        <Textarea
          id="s-ar-intro"
          value={d.intro}
          onChange={(e) => set("intro", e.target.value)}
          maxLength={LIMITS.intro}
          rows={4}
          placeholder="Thanks for getting in touch. We have your message and will reply soon."
          aria-describedby="s-ar-intro-hint"
        />
      </Field>
      <div className={HALF}>
        <Field id="s-ar-from" label="From name" hint="The address is always ours." error={err("fromName")}>
          <Input id="s-ar-from" value={d.fromName} onChange={(e) => set("fromName", e.target.value)} maxLength={LIMITS.fromName} autoComplete="off" enterKeyHint="done" placeholder={form.settings.fromName ?? "WebfreeForm"} />
        </Field>
        <div>
          <Label htmlFor="s-ar-reply">Reply-to address</Label>
          <Select value={d.replyTo} onValueChange={(v) => set("replyTo", v)}>
            <SelectTrigger id="s-ar-reply" className="w-full" aria-describedby="s-ar-reply-hint">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>No reply-to</SelectItem>
              {verified.map((e) => (
                <SelectItem key={e.id} value={e.email}>
                  {e.email}
                </SelectItem>
              ))}
              {d.replyTo !== NONE && !verified.some((e) => e.email === d.replyTo) && <SelectItem value={d.replyTo}>{d.replyTo}</SelectItem>}
            </SelectContent>
          </Select>
          <p id="s-ar-reply-hint" className="mt-1.5 text-[12.5px] text-fog">
            One of your verified linked emails.
          </p>
          {err("replyTo") && (
            <p role="alert" className="mt-1.5 text-[12.5px] font-[510] text-soft-red">
              {err("replyTo")}
            </p>
          )}
        </div>
      </div>
      <div className={HALF}>
        <Field id="s-ar-cap" label="Daily limit" hint={`Most autoresponses this form sends in 24 hours. Up to ${planCap}.`} error={err("dailyCap")}>
          <Input
            id="s-ar-cap"
            type="number"
            inputMode="numeric"
            min={1}
            max={planCap}
            step={1}
            value={d.cap}
            onChange={(e) => set("cap", e.target.value)}
            autoComplete="off"
            enterKeyHint="done"
            placeholder={String(planCap)}
          />
        </Field>
      </div>
    </FormSection>
  );
}
