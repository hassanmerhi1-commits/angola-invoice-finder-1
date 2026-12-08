import * as React from 'react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface NumericInputProps
  extends Omit<React.ComponentProps<'input'>, 'type' | 'value' | 'onChange'> {
  value: number;
  onValueChange: (value: number) => void;
  /** Whole numbers only (quantity, stock). */
  integer?: boolean;
  min?: number;
  max?: number;
}

/**
 * Text-based numeric field so users can type freely (type="number" + parseInt on
 * every keystroke blocks multi-digit entry in controlled React inputs).
 */
export const NumericInput = React.forwardRef<HTMLInputElement, NumericInputProps>(
  ({ value, onValueChange, integer = false, min, max, className, onFocus, onBlur, ...props }, ref) => {
    const [draft, setDraft] = React.useState<string | null>(null);

    React.useEffect(() => {
      setDraft((current) => {
        if (current !== null) {
          const parsed = integer ? parseInt(current, 10) : parseFloat(current.replace(',', '.'));
          if (!Number.isNaN(parsed) && parsed === value) return current;
        }
        return null;
      });
    }, [value, integer]);

    const clamp = React.useCallback(
      (n: number) => {
        let v = n;
        if (min !== undefined) v = Math.max(min, v);
        if (max !== undefined) v = Math.min(max, v);
        return v;
      },
      [min, max],
    );

    const displayValue = draft !== null ? draft : String(value);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const incoming = e.target.value;
      // Integer mode rejects a comma outright so "12," cannot become 12 followed by extra digits.
      if (integer) {
        if (incoming !== '' && !/^\d*$/.test(incoming)) return;
      }
      const raw = integer ? incoming : incoming.replace(/\s/g, '').replace(/,/g, '.');
      if (!integer && raw !== '' && !/^-?\d*\.?\d*$/.test(raw)) {
        return;
      }

      setDraft(raw);

      if (raw === '' || raw === '-' || raw === '.' || raw === '-.') return;

      const parsed = integer ? parseInt(raw, 10) : parseFloat(raw);
      if (Number.isNaN(parsed)) return;
      onValueChange(clamp(parsed));
    };

    const commitDraft = () => {
      if (draft === null) return;
      const normalized = integer ? draft : draft.replace(/\s/g, '').replace(/,/g, '.');
      if (normalized === '' || normalized === '-' || normalized === '.' || normalized === '-.') {
        onValueChange(min !== undefined ? min : 0);
      } else {
        const parsed = integer ? parseInt(normalized, 10) : parseFloat(normalized);
        if (!Number.isNaN(parsed)) onValueChange(clamp(parsed));
      }
      setDraft(null);
    };

    return (
      <Input
        ref={ref}
        type="text"
        inputMode={integer ? 'numeric' : 'decimal'}
        autoComplete="off"
        value={displayValue}
        onChange={handleChange}
        onFocus={(e) => {
          setDraft(String(value));
          requestAnimationFrame(() => e.target.select());
          onFocus?.(e);
        }}
        onBlur={(e) => {
          commitDraft();
          onBlur?.(e);
        }}
        className={cn(className)}
        {...props}
      />
    );
  },
);
NumericInput.displayName = 'NumericInput';
