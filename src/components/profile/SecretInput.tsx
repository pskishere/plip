import { useId, useState } from 'react';
import { translate } from '../../lib/i18n';
import { Eye, EyeOff } from '../icons/IconfontIcons';

interface SecretInputProps {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  id?: string;
  autoFocus?: boolean;
  className?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
  spellCheck?: boolean;
  autoCapitalize?: string;
  autoComplete?: string;
  name?: string;
  readOnly?: boolean;
}

/**
 * A field for a secret, with a button that shows or hides it. The secret
 * is hidden by default, and the button says what it will do.
 */
export function SecretInput({
  value,
  onChange,
  placeholder,
  id,
  autoFocus,
  className,
  ...rest
}: SecretInputProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const [visible, setVisible] = useState(false);

  return (
    <div className="plip-settings-secret">
      <input
        id={fieldId}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        data-drawer-autofocus={autoFocus || undefined}
        placeholder={placeholder}
        spellCheck={rest.spellCheck ?? false}
        autoCapitalize={rest.autoCapitalize ?? 'none'}
        autoCorrect="off"
        autoComplete={rest.autoComplete ?? 'off'}
        data-lpignore="true"
        data-1p-ignore="true"
        data-bwignore="true"
        data-form-type="other"
        name={rest.name}
        readOnly={rest.readOnly}
        aria-invalid={rest['aria-invalid']}
        aria-describedby={rest['aria-describedby']}
        className={`plip-settings-field ${className ?? ''}`}
      />
      <button
        type="button"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? translate('隐藏') : translate('显示')}
        title={visible ? translate('隐藏') : translate('显示')}
        aria-pressed={visible}
        className="rounded-full"
      >
        {visible ? (
          <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
