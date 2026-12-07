import { Eye, EyeOff } from 'lucide-react';
import { useId, useState, type ChangeEventHandler, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { cx } from './ui.tsx';

export type PasswordFieldProps = Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'children' | 'value' | 'defaultValue' | 'onChange'> & {
  label: string;
  value: string;
  onChange: ChangeEventHandler<HTMLInputElement>;
  hint?: ReactNode;
  error?: string | null;
};

/** Owns its label: do not wrap this input and its toggle in Field's implicit label. */
export function PasswordField({ label, hint, error, id, className, disabled, 'aria-invalid': invalid, 'aria-describedby': describedBy, ...inputProps }: PasswordFieldProps) {
  const generatedId = useId();
  const inputId = id ?? `password-${generatedId}`;
  const [visible, setVisible] = useState(false);
  const toggleLabel = `${visible ? 'Hide' : 'Show'} ${label}`;
  const messageId = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;
  const descriptionIds = [describedBy, messageId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="min-w-0">
      <label htmlFor={inputId} className="mb-1 flex items-baseline justify-between gap-2 text-sm font-medium">
        {label}
      </label>
      <div className="relative">
        <input
          {...inputProps}
          id={inputId}
          type={visible ? 'text' : 'password'}
          className={cx('field min-h-12 min-w-0 pr-14', className)}
          disabled={disabled}
          aria-invalid={invalid ?? Boolean(error)}
          aria-describedby={descriptionIds}
        />
        <button
          type="button"
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-pressed={visible}
          aria-controls={inputId}
          disabled={disabled}
          onClick={() => setVisible((current) => !current)}
          className="absolute right-0.5 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-fg-soft transition-colors hover:bg-mute hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          {visible ? <EyeOff size={18} aria-hidden="true" focusable="false" /> : <Eye size={18} aria-hidden="true" focusable="false" />}
        </button>
      </div>
      {error ? (
        <span id={messageId} role="alert" className="mt-1 block text-[13px] text-danger">{error}</span>
      ) : (
        hint && <span id={messageId} className="mt-1 block text-[13px] font-normal text-fg-mute">{hint}</span>
      )}
    </div>
  );
}
