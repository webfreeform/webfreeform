import { X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { FormDetail, SettingsPatch } from "../../lib/api";
import { useMe } from "../../lib/queries";
import { ProTag, ToggleRow } from "../app/Status";
import { Input, Textarea } from "../ui/input";
import { Field, Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { FormSection, HALF, NO_AUTOFIX, SaveButton, SubHeading, fieldError, useDraft, useSave } from "./shared";

type ListKey = "words" | "emails" | "domains";

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Spam rules: the owner's own block lists, the duplicate filter and the AI check (on by default). The server normalises
 * every entry (case, spacing, duplicates) and checks the plan; a match sends the submission to the Spam tab.
 */
export function SpamRulesSection({ form, icon }: { form: FormDetail; icon: ReactNode }) {
  const me = useMe();
  const save = useSave(form, "Spam rules");
  const r = form.settings.spamRules;
  const limits = me.data?.features.spamRules;
  const allowed = limits ? limits.enabled : true;
  const aiAllowed = limits ? limits.aiCheck : true;
  const max = limits?.maxEntriesPerList ?? 200;

  const initial = () => ({
    words: r.words.join("\n"),
    emails: r.emails.join("\n"),
    domains: r.domains.join("\n"),
    blockedCountries: r.blockedCountries,
    allowedCountries: r.allowedCountries,
    dupOn: r.duplicate.enabled,
    minutes: String(r.duplicate.minutes),
    ai: r.aiCheck,
  });
  const [d, set, sent] = useDraft(initial());

  const patch = (): NonNullable<SettingsPatch["spamRules"]> => {
    const p: NonNullable<SettingsPatch["spamRules"]> = {};
    for (const k of ["words", "emails", "domains"] as const) if (!sameList(lines(d[k]), r[k])) p[k] = lines(d[k]);
    for (const k of ["blockedCountries", "allowedCountries"] as const) if (!sameList(d[k], r[k])) p[k] = d[k];
    // Switched off, an emptied or odd minutes box keeps the saved window instead of failing the save.
    const typed = Number(d.minutes);
    const minutes = d.dupOn || (Number.isInteger(typed) && typed >= 1 && typed <= 1440) ? typed : r.duplicate.minutes;
    if (d.dupOn !== r.duplicate.enabled || minutes !== r.duplicate.minutes) p.duplicate = { enabled: d.dupOn, minutes };
    if (d.ai !== r.aiCheck) p.aiCheck = d.ai;
    return p;
  };
  const dirty = Object.keys(patch()).length > 0;
  const err = (k: string) => fieldError(save, `spamRules.${k}`);

  const list = (key: ListKey, label: string, hint: string, placeholder: string) => (
    <Field id={`s-rules-${key}`} label={label} hint={hint} error={err(key)} aside={<span className="text-[12px] text-ash tabular-nums">{lines(d[key]).length}/{max}</span>}>
      <Textarea
        id={`s-rules-${key}`}
        value={d[key]}
        onChange={(e) => set(key, e.target.value)}
        rows={3}
        {...NO_AUTOFIX}
        placeholder={placeholder}
        aria-describedby={`s-rules-${key}-hint`}
      />
    </Field>
  );

  return (
    <FormSection
      id="rules"
      icon={icon}
      title="Spam rules"
      badge={!allowed ? <ProTag /> : undefined}
      description="Your own rules on top of the spam filter. Anything that matches goes to the Spam tab and is never emailed."
      onSubmit={() => save.mutate({ spamRules: patch() }, sent())}
      footer={<SaveButton pending={save.isPending} dirty={dirty} />}
    >
      {fieldError(save, "spamRules") && (
        <p role="alert" className="text-[13px]/5 font-[510] text-soft-red">
          {fieldError(save, "spamRules")}
        </p>
      )}
      {list("words", "Blocked words", "One word or phrase per line. Matches whole words in any field or the subject, in any case.", "casino\nguest post")}
      <div className={HALF}>
        {list("emails", "Blocked emails", "One address per line.", "spammer@example.com")}
        {list("domains", "Blocked email domains", "One per line. Also blocks subdomains.", "example.com")}
      </div>

      <SubHeading>Countries</SubHeading>
      <div className={HALF}>
        <CountryInput
          id="s-rules-block"
          label="Block these countries"
          value={d.blockedCountries}
          onChange={(v) => set("blockedCountries", v)}
          max={max}
          error={err("blockedCountries")}
        />
        <CountryInput
          id="s-rules-allow"
          label="Only accept these countries"
          value={d.allowedCountries}
          onChange={(v) => set("allowedCountries", v)}
          max={max}
          error={err("allowedCountries")}
          emptyNote="Empty accepts every country."
        />
      </div>
      <p className="-mt-2 text-[12.5px] text-fog">
        Two-letter codes, such as GB, US or DE. We use the country Cloudflare sees for the visitor. When it is unknown, the submission is let
        through.
      </p>

      <SubHeading>Duplicates and AI</SubHeading>
      <ToggleRow
        id="s-rules-dup"
        label="Filter duplicates"
        description="The same answers sent to this form again within the time below go to spam."
        note={err("duplicate.minutes") ?? undefined}
        control={<Switch id="s-rules-dup" checked={d.dupOn} onCheckedChange={(v) => set("dupOn", v)} aria-describedby="s-rules-dup-desc" />}
      />
      <div className={HALF}>
        <Field id="s-rules-minutes" label="Duplicate window (minutes)" hint="From 1 to 1440 (one day).">
          <Input
            id="s-rules-minutes"
            type="number"
            inputMode="numeric"
            min={1}
            max={1440}
            step={1}
            value={d.minutes}
            onChange={(e) => set("minutes", e.target.value)}
            disabled={!d.dupOn}
            required={d.dupOn}
            autoComplete="off"
            enterKeyHint="done"
          />
        </Field>
      </div>
      <ToggleRow
        id="s-rules-ai"
        label="AI spam check"
        badge={!aiAllowed ? <ProTag /> : undefined}
        description={`On by default. An AI model reads new submissions that passed the other checks and sends clear spam to the Spam tab. The text isn't stored or used for training.${limits ? ` Up to ${limits.aiChecksPerDay.toLocaleString("en-GB")} checks a day.` : ""}`}
        note={err("aiCheck") ?? undefined}
        control={
          <Switch id="s-rules-ai" checked={d.ai} onCheckedChange={(v) => set("ai", v)} disabled={!d.ai && !aiAllowed} aria-describedby="s-rules-ai-desc" />
        }
      />
    </FormSection>
  );
}

/** Chip input for ISO country codes: type a code and press Enter, comma or space. */
function CountryInput({
  id,
  label,
  value,
  onChange,
  max,
  error,
  emptyNote,
}: {
  id: string;
  label: string;
  value: string[];
  onChange: (v: string[]) => void;
  max: number;
  error: string | null;
  emptyNote?: string;
}) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    const codes = text
      .split(/[\s,;]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    if (codes.length === 0) return;
    const bad = codes.find((c) => !/^(?:[A-Z]{2}|T1)$/.test(c) || c === "XX");
    if (bad) {
      setProblem(`${bad} is not a two-letter country code.`);
      return;
    }
    const next = [...new Set([...value, ...codes])];
    if (next.length > max) {
      setProblem(`Add at most ${max} countries.`);
      return;
    }
    onChange(next);
    setText("");
    setProblem(null);
  };
  const shown = problem ?? error;
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setProblem(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "," || e.key === " ") {
            if (!text.trim()) return;
            e.preventDefault(); // Enter adds the code instead of saving the section
            add();
          }
        }}
        onBlur={add}
        maxLength={60}
        autoComplete="off"
        {...NO_AUTOFIX}
        enterKeyHint="done"
        placeholder="e.g. RU"
        aria-invalid={shown ? true : undefined}
      />
      {value.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={label}>
          {value.map((c) => (
            <li key={c} className="inline-flex h-[22px] items-center gap-1 rounded-full border border-white/15 bg-white/[0.06] pr-1 pl-2 text-xs font-[510] text-bone">
              {c}
              <button
                type="button"
                className="grid size-4 place-items-center rounded-full text-fog hover:bg-white/10 hover:text-paper"
                aria-label={`Remove ${c}`}
                onClick={() => onChange(value.filter((x) => x !== c))}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        emptyNote && <p className="mt-1.5 text-[12.5px] text-fog">{emptyNote}</p>
      )}
      {shown && (
        <p role="alert" className="mt-1.5 text-[12.5px] font-[510] text-soft-red">
          {shown}
        </p>
      )}
    </div>
  );
}
