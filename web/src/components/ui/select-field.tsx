import { Children, isValidElement, type ReactNode } from 'react';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

export { SelectItem };

interface SelectFieldProps {
  id?: string;
  'aria-label'?: string;
  value: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
  className?: string;
  icon?: ReactNode;
  children: ReactNode;
}

export function SelectField({ value, onValueChange, disabled, children, className, icon, ...props }: SelectFieldProps) {
  // Resolve labels before the portalled menu mounts, including async option lists.
  const items = Children.toArray(children).flatMap(child =>
    isValidElement<{ value: string; children: ReactNode }>(child)
      ? [{ value: child.props.value, label: child.props.children }]
      : [],
  );
  const selected = items.find(item => item.value === value);
  return (
    <Select
      items={items}
      value={selected?.value ?? null}
      disabled={disabled || items.length === 0}
      onValueChange={next => { if (next !== null) onValueChange(next); }}
    >
      <SelectTrigger
        {...props}
        size="sm"
        className={cn('h-8 min-h-0 w-auto min-w-0 max-w-full cursor-pointer gap-2 px-2.5 text-xs sm:min-h-0 sm:text-xs', className)}
      >
        {icon}
        <SelectValue>{selected?.label ?? "请选择"}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false} sideOffset={6}
        className="max-h-[min(18rem,var(--available-height))] max-w-[min(24rem,var(--available-width))] overscroll-contain p-1.5">
        {children}
      </SelectPopup>
    </Select>
  );
}
