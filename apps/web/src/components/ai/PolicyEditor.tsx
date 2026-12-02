// Per-task model policy: provider, model, output cap, temperature and optional prices, with
// reset to the built-in default. Defaults come from the server (config data), never from this file.
import { zodResolver } from '@hookform/resolvers/zod';
import { Pencil } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { FormError } from '@/components/FormError';
import { FormField } from '@/components/FormField';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { applyServerError, numberText } from '@/lib/forms';
import {
  providerLabel,
  PROVIDERS,
  useAiKeys,
  usePolicies,
  useResetPolicy,
  useSavePolicy,
  useValidateKey,
  type ModelPolicy,
  type ProviderId,
  type TaskPolicy,
} from './api';
import { modelMenu, type ModelMenu } from './modelMenu';

/** Mirrors the server's MAX_PRICE_OVERRIDE_USD_PER_MTOK. */
const MAX_PRICE = 10_000;

const PriceText = z
  .string()
  .trim()
  .refine(
    (s) => s === '' || (Number.isFinite(Number(s)) && Number(s) >= 0 && Number(s) <= MAX_PRICE),
    { message: `Leave blank, or enter 0 to ${MAX_PRICE}` },
  );

function isAllowedBaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username !== '' || url.password !== '') return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

const PolicyFormSchema = z
  .object({
    provider: z.enum(PROVIDERS),
    model: z.string().trim().min(1, 'Choose or enter a model').max(200),
    maxOutputTokens: z
      .string()
      .trim()
      .refine((s) => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 200_000, {
        message: 'Enter a whole number from 1 to 200000',
      }),
    temperature: z
      .string()
      .trim()
      .refine((s) => s === '' || (Number.isFinite(Number(s)) && Number(s) >= 0 && Number(s) <= 2), {
        message: 'Leave blank, or enter 0 to 2',
      }),
    baseUrl: z.string().trim().max(2048),
    inputUsdPerMTok: PriceText,
    outputUsdPerMTok: PriceText,
  })
  .superRefine((v, ctx) => {
    if (v.provider === 'openai_compatible' && !isAllowedBaseUrl(v.baseUrl)) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'Use an https URL, or http://localhost for a local runtime',
      });
    }
  });
type PolicyForm = z.infer<typeof PolicyFormSchema>;

function toForm(p: ModelPolicy): PolicyForm {
  return {
    provider: p.provider,
    model: p.model,
    maxOutputTokens: String(p.maxOutputTokens),
    temperature: numberText(p.temperature),
    baseUrl: p.baseUrl ?? '',
    inputUsdPerMTok: numberText(p.inputUsdPerMTok),
    outputUsdPerMTok: numberText(p.outputUsdPerMTok),
  };
}

function toPolicy(f: PolicyForm): ModelPolicy {
  return {
    provider: f.provider,
    model: f.model,
    maxOutputTokens: Number(f.maxOutputTokens),
    ...(f.temperature === '' ? {} : { temperature: Number(f.temperature) }),
    ...(f.provider === 'openai_compatible' ? { baseUrl: f.baseUrl } : {}),
    ...(f.inputUsdPerMTok === '' ? {} : { inputUsdPerMTok: Number(f.inputUsdPerMTok) }),
    ...(f.outputUsdPerMTok === '' ? {} : { outputUsdPerMTok: Number(f.outputUsdPerMTok) }),
  };
}

function PolicyForm({ task, onDone }: { task: TaskPolicy; onDone: () => void }) {
  const save = useSavePolicy();
  const reset = useResetPolicy();
  const [formError, setFormError] = useState<string | null>(null);
  const form = useForm<PolicyForm>({
    resolver: zodResolver(PolicyFormSchema),
    defaultValues: toForm(task.override ?? task.defaultPolicy),
  });
  const { errors, isSubmitting } = form.formState;
  const provider = form.watch('provider');
  const model = form.watch('model');
  // From GET /ai/keys, which the page has already loaded: no provider is asked (#1083).
  const keys = useAiKeys();
  const validate = useValidateKey();
  const menu = modelMenu(keys.data ?? [], provider, form.watch('baseUrl'));
  const initial = task.override ?? task.defaultPolicy;
  const isDefault = (id: string) =>
    task.defaultPolicy.provider === provider && task.defaultPolicy.model === id;
  const listed = menu.kind === 'list' && menu.ids.includes(model);
  /** A model the menu offers, as its option reads. */
  const optionText = (id: string, available: boolean) => {
    const notes = [
      isDefault(id) ? 'default' : null,
      available ? null : 'not available on the key in use',
    ];
    const said = notes.filter((n) => n !== null);
    return said.length === 0 ? id : `${id} (${said.join(', ')})`;
  };
  /** Another provider: a model of the one before does not belong to it, but the task's own comes back. */
  const onProvider = (next: ProviderId) => {
    if (next === initial.provider) {
      form.setValue('model', initial.model);
      return;
    }
    const nextMenu = modelMenu(keys.data ?? [], next, form.getValues('baseUrl'));
    if (!(nextMenu.kind === 'list' && nextMenu.ids.includes(form.getValues('model')))) {
      form.setValue('model', '');
    }
  };

  const submit = form.handleSubmit(async (values) => {
    setFormError(null);
    try {
      await save.mutateAsync({ taskKey: task.taskKey, policy: toPolicy(values) });
      onDone();
    } catch (err) {
      setFormError(
        applyServerError(err, form.setError, [
          'provider',
          'model',
          'maxOutputTokens',
          'temperature',
          'baseUrl',
          'inputUsdPerMTok',
          'outputUsdPerMTok',
        ]),
      );
    }
  });

  return (
    <form onSubmit={submit} noValidate className="grid gap-4 py-2 sm:grid-cols-2">
      <FormError message={formError} className="sm:col-span-2" />
      <FormField label="Provider" error={errors.provider?.message}>
        {(p) => (
          <Select
            {...p}
            {...form.register('provider', {
              onChange: (e: { target: { value: string } }) =>
                onProvider(e.target.value as ProviderId),
            })}
          >
            {PROVIDERS.map((id) => (
              <option key={id} value={id}>
                {providerLabel(id)}
              </option>
            ))}
          </Select>
        )}
      </FormField>
      <FormField
        label="Model"
        error={errors.model?.message}
        hint={modelNotice(menu, provider, validate)}
      >
        {(p) =>
          menu.kind === 'free' ? (
            <Input {...p} spellCheck={false} {...form.register('model')} />
          ) : (
            <Select
              {...p}
              {...form.register('model')}
              // Controlled: what is shown is what is saved, whichever option is first and however
              // the options change under an open form (a provider switched back, the keys loaded).
              value={model}
            >
              {model === '' ? <option value="">Choose a model</option> : null}
              {model !== '' && !listed ? (
                <option value={model}>{optionText(model, false)}</option>
              ) : null}
              {menu.kind === 'list'
                ? menu.ids.map((id) => (
                    <option key={id} value={id}>
                      {optionText(id, true)}
                    </option>
                  ))
                : null}
            </Select>
          )
        }
      </FormField>
      <FormField label="Max output tokens" error={errors.maxOutputTokens?.message}>
        {(p) => <Input {...p} inputMode="numeric" {...form.register('maxOutputTokens')} />}
      </FormField>
      <FormField
        label="Temperature"
        error={errors.temperature?.message}
        hint="Blank uses the provider default. Some models reject this setting."
      >
        {(p) => <Input {...p} inputMode="decimal" {...form.register('temperature')} />}
      </FormField>
      {provider === 'openai_compatible' ? (
        <FormField
          label="Base URL"
          error={errors.baseUrl?.message}
          hint="https, or http://localhost for a local runtime. Your openai_compatible key is sent here."
          className="sm:col-span-2"
        >
          {(p) => (
            <Input
              {...p}
              type="url"
              spellCheck={false}
              placeholder="http://localhost:11434/v1"
              {...form.register('baseUrl')}
            />
          )}
        </FormField>
      ) : null}
      <FormField
        label="Input price (USD per million tokens)"
        error={errors.inputUsdPerMTok?.message}
        hint="Optional. Blank uses the built-in price list."
      >
        {(p) => <Input {...p} inputMode="decimal" {...form.register('inputUsdPerMTok')} />}
      </FormField>
      <FormField
        label="Output price (USD per million tokens)"
        error={errors.outputUsdPerMTok?.message}
        hint="Optional. Set both for a model without a list price, such as a local runtime."
      >
        {(p) => <Input {...p} inputMode="decimal" {...form.register('outputUsdPerMTok')} />}
      </FormField>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? 'Saving...' : 'Save'}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        {task.override !== null ? (
          <Button
            type="button"
            variant="outline"
            className="sm:ml-auto"
            onClick={() => {
              reset.mutate(task.taskKey);
              onDone();
            }}
          >
            Reset to default
          </Button>
        ) : null}
      </div>
    </form>
  );
}

const toKeys = (
  <a href="#provider-keys" className="underline underline-offset-2">
    Provider keys
  </a>
);

/** Why the menu offers what it does, and Validate when the key's list is older than the key. */
function modelNotice(
  menu: ModelMenu,
  provider: ProviderId,
  validate: ReturnType<typeof useValidateKey>,
): ReactNode {
  const name = providerLabel(provider);
  const key = menu.key;
  const said =
    menu.kind === 'free' ? (
      menu.why === 'no_list' ? (
        'The name could not be checked: this endpoint gives no model list.'
      ) : (
        'The name could not be checked: the key was not checked at this endpoint yet.'
      )
    ) : menu.kind === 'none' ? (
      menu.why === 'no_key' ? (
        <>
          No {name} key, so no models are listed. Add one in {toKeys}.
        </>
      ) : menu.why === 'failed' ? (
        <>
          The {name} key in use failed its check, so it lists no models. See {toKeys}.
        </>
      ) : (
        `The ${name} key in use has no model list.`
      )
    ) : null;
  const stale = menu.stale && key !== null;
  if (said === null && !stale) return null;
  return (
    <span className="grid gap-1">
      {said === null ? null : <span>{said}</span>}
      {stale ? (
        <span className="flex flex-wrap items-center gap-2">
          The key changed since its models were listed, or they never were.
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Validate the ${name} key`}
            disabled={validate.isPending}
            onClick={() => validate.mutate(key.id)}
          >
            {validate.isPending ? 'Checking...' : 'Validate'}
          </Button>
        </span>
      ) : null}
    </span>
  );
}

export function PolicyEditor() {
  const policies = usePolicies();
  const [editing, setEditing] = useState<string | null>(null);

  if (policies.isPending)
    return <p className="text-sm text-muted-foreground">Loading policies...</p>;
  if (policies.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not load model policies.
      </p>
    );
  }

  return (
    <div className="grid gap-3">
      <p className="max-w-prose text-sm text-muted-foreground">
        Daily budget: ${policies.data.budget.perTaskDailyUsd.toFixed(2)} per task, measured by
        estimated cost. Calls for a task stop once it is reached, until the next UTC day. Models
        without a list price (including local or gateway models) are counted at the highest listed
        price unless you set the policy&apos;s own prices.
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Task</TableHead>
            <TableHead>Model</TableHead>
            <TableHead className="text-right">Max output</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {policies.data.items.map((task) => {
            const effective = task.override ?? task.defaultPolicy;
            return [
              <TableRow key={task.taskKey}>
                <TableCell>
                  <div className="font-mono text-xs">{task.taskKey}</div>
                  <div className="text-xs text-muted-foreground">{task.description}</div>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{effective.model}</span>
                    <Badge variant={task.override === null ? 'secondary' : 'default'}>
                      {task.override === null ? 'Default' : 'Custom'}
                    </Badge>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {providerLabel(effective.provider)}
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {effective.maxOutputTokens.toLocaleString()}
                </TableCell>
                <TableCell>
                  <IconButton
                    variant="ghost"
                    label={`Edit model for ${task.taskKey}`}
                    aria-expanded={editing === task.taskKey}
                    onClick={() => setEditing(editing === task.taskKey ? null : task.taskKey)}
                  >
                    <Pencil aria-hidden="true" />
                  </IconButton>
                </TableCell>
              </TableRow>,
              editing === task.taskKey ? (
                <TableRow key={`${task.taskKey}-edit`}>
                  <TableCell colSpan={4}>
                    <PolicyForm task={task} onDone={() => setEditing(null)} />
                  </TableCell>
                </TableRow>
              ) : null,
            ];
          })}
        </TableBody>
      </Table>
    </div>
  );
}
