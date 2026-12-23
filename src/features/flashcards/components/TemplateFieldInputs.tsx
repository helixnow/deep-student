import React from 'react';
import type { TemplateEditField } from '../reviewCardEditFields';

interface TemplateFieldInputsProps {
  fields: TemplateEditField[];
  changes: Record<string, string>;
  onChange: (field: TemplateEditField, value: string) => void;
  disabled?: boolean;
}

export function hasMissingTemplateFields(fields: TemplateEditField[], changes: Record<string, string>): boolean {
  return fields.some(({ name, value, required }) =>
    required && !(typeof changes[name] === 'string' ? changes[name] : value).trim());
}

export function TemplateFieldInputs({ fields, changes, onChange, disabled }: TemplateFieldInputsProps) {
  if (!fields.length) return null;
  return (
    <div className="grid min-w-0 gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr))]">
      {fields.map((field) => (
        <label key={field.name} className="flex min-w-0 flex-col gap-1.5 text-left text-sm font-medium [overflow-wrap:anywhere]">
          <span>
            {field.name}
            {field.required && <span aria-hidden="true" className="ml-1 text-destructive">*</span>}
          </span>
          <textarea
            aria-label={field.name}
            required={field.required}
            rows={2}
            disabled={disabled}
            placeholder={field.description}
            value={typeof changes[field.name] === 'string' ? changes[field.name] : field.value}
            onChange={(event) => onChange(field, event.target.value)}
            className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-base font-normal text-foreground outline-none focus:border-ring sm:text-sm"
          />
        </label>
      ))}
    </div>
  );
}
