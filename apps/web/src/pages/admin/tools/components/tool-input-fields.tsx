import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, X } from 'lucide-react';
import type { ToolInputSchema } from '@aime/shared/tools';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { PasswordInput } from '@/components/password-input';

import {
  fieldKind,
  initialValue,
  schemaObject,
  type Schema,
  type Values,
} from '../input-schema';

type EditorProps = {
  schema: ToolInputSchema;
  value: unknown;
  onChange: (value: unknown) => void;
};

function ObjectFields({ schema, value, onChange }: EditorProps) {
  const values = (value ?? {}) as Values;
  return Object.entries(schema.properties ?? {}).map(([name, child]) => (
    <InputField
      key={name}
      name={name}
      schema={schemaObject(child)}
      required={schema.required?.includes(name)}
      value={Object.hasOwn(values, name) ? values[name] : undefined}
      onChange={(next) => {
        const updated = { ...values, [name]: next };
        if (next === undefined) delete updated[name];
        onChange(updated);
      }}
    />
  ));
}

function ArrayFields({ schema, value, onChange }: EditorProps) {
  const { t } = useTranslation();
  const values = Array.isArray(value) ? value : [];
  const itemSchema = schemaObject(schema.items as Schema);
  const nextKey = useRef(values.length);
  const [keys, setKeys] = useState(() => values.map((_, index) => index));
  return (
    <>
      {values.map((item, index) => (
        <div key={keys[index]} className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <InputField
              schema={itemSchema}
              name={t('tools.arrayItem', { count: index + 1 })}
              required
              value={item}
              onChange={(next) =>
                onChange(values.map((old, i) => (i === index ? next : old)))
              }
            />
          </div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('tools.removeItem', { count: index + 1 })}
            onClick={() => {
              setKeys(keys.filter((_, i) => i !== index));
              onChange(values.filter((_, i) => i !== index));
            }}
          >
            <X />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          setKeys([...keys, nextKey.current++]);
          onChange([...values, initialValue(itemSchema)]);
        }}
      >
        <Plus />
        {t('tools.addItem')}
      </Button>
    </>
  );
}

function InputField({
  schema,
  value,
  onChange,
  name,
  required = false,
}: EditorProps & { name: string; required?: boolean }) {
  const { t } = useTranslation();
  const id = useId();
  const kind = fieldKind(schema);
  const title = schema.title ?? name;
  const label = (
    <>
      {title}
      {required && (
        <span aria-hidden className="text-destructive">
          {' '}
          *
        </span>
      )}
    </>
  );
  const hint = schema.description && (
    <p
      id={id + '-hint'}
      className="text-xs leading-relaxed text-muted-foreground"
    >
      {schema.description}
    </p>
  );
  const control = {
    id,
    required,
    'aria-describedby': schema.description ? id + '-hint' : undefined,
  };
  if (kind === 'object' || kind === 'array') {
    const active = required || value !== undefined;
    return (
      <fieldset className="min-w-0 space-y-3 rounded-lg border p-3">
        <legend className="px-1 text-sm font-medium">{label}</legend>
        {hint}
        {!required && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onChange(active ? undefined : initialValue(schema))}
          >
            {t(active ? 'tools.omitParameter' : 'tools.includeParameter')}
          </Button>
        )}
        {active &&
          (kind === 'object' ? (
            <ObjectFields {...{ schema, value, onChange }} />
          ) : (
            <ArrayFields {...{ schema, value, onChange }} />
          ))}
      </fieldset>
    );
  }
  const choices = Object.hasOwn(schema, 'const')
    ? [schema.const]
    : (schema.enum ?? [true, false]);
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} className="break-all">
        {label}
      </Label>
      {kind === 'choice' ? (
        <Select
          required={required}
          value={value === undefined ? '' : JSON.stringify(value)}
          onValueChange={(selected) =>
            onChange(
              !selected || selected === '__omit'
                ? undefined
                : JSON.parse(selected),
            )
          }
        >
          <SelectTrigger
            {...control}
            aria-required={required}
            className="w-full"
          >
            <SelectValue
              placeholder={t(required ? 'tools.chooseValue' : 'tools.omitted')}
            />
          </SelectTrigger>
          <SelectContent>
            {!required && (
              <SelectItem value="__omit">{t('tools.omitted')}</SelectItem>
            )}
            {choices.map((choice) => (
              <SelectItem
                key={JSON.stringify(choice)}
                value={JSON.stringify(choice)}
              >
                {typeof choice === 'string'
                  ? choice || '""'
                  : JSON.stringify(choice)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : kind === 'number' || kind === 'integer' ? (
        <Input
          {...control}
          type="number"
          step={kind === 'integer' ? 1 : 'any'}
          defaultValue={typeof value === 'number' ? value : ''}
          onChange={(e) =>
            onChange(
              Number.isFinite(e.currentTarget.valueAsNumber)
                ? e.currentTarget.valueAsNumber
                : undefined,
            )
          }
        />
      ) : kind === 'string' ? (
        schema.format === 'password' || schema.format === 'secret' ? (
          <PasswordInput
            {...control}
            value={String(value ?? '')}
            onChange={(e) => onChange(e.target.value || undefined)}
          />
        ) : (
          <Textarea
            {...control}
            rows={1}
            className="min-h-9 resize-y"
            value={String(value ?? '')}
            onChange={(e) => onChange(e.target.value || undefined)}
          />
        )
      ) : (
        <Textarea
          {...control}
          className="font-mono text-xs"
          placeholder="JSON"
          defaultValue={JSON.stringify(value, null, 2)}
          onChange={(e) => {
            const field = e.currentTarget;
            field.setCustomValidity('');
            try {
              onChange(
                field.value.trim() ? JSON.parse(field.value) : undefined,
              );
            } catch {
              field.setCustomValidity(t('tools.invalidJson'));
            }
          }}
        />
      )}
      {hint}
    </div>
  );
}

export function ToolInputFields({
  schema,
  value,
  onChange,
}: {
  schema: ToolInputSchema;
  value: Values;
  onChange: (value: Values) => void;
}) {
  const { t } = useTranslation();
  if (fieldKind(schema) === 'object') {
    return Object.keys(schema.properties ?? {}).length ? (
      <ObjectFields
        schema={schema}
        value={value}
        onChange={(v) => onChange(v as Values)}
      />
    ) : (
      <p className="text-sm text-muted-foreground">{t('tools.noParameters')}</p>
    );
  }
  return (
    <InputField
      name={t('tools.inputParameters')}
      schema={schema}
      required
      value={value}
      onChange={(v) => onChange(v as Values)}
    />
  );
}
