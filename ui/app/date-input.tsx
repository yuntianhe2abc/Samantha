'use client';

import { useState } from 'react';

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function display(iso: string) {
  if (!iso) return '';
  const [year, month, day] = iso.split('-');
  return day + ' ' + months[Number(month) - 1] + ' ' + year;
}

function parse(text: string) {
  const clean = text.trim();
  let iso = clean;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    const match = /^(\d{1,2})\s+([a-z]{3})\s+(\d{4})$/i.exec(clean);
    if (!match) return '';
    const month = months.findIndex(name => name.toLowerCase() === match[2].toLowerCase()) + 1;
    if (!month) return '';
    iso = match[3] + '-' + String(month).padStart(2, '0') + '-' + match[1].padStart(2, '0');
  }
  const date = new Date(iso);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : '';
}

export function DateInput({ value, onChange, required = true }: { value: string; onChange: (iso: string) => void; required?: boolean }) {
  const [text, setText] = useState(() => display(value));
  return <input
    type="text"
    required={required}
    maxLength={16}
    placeholder={required ? 'DD MMM YYYY' : 'Not applicable'}
    value={text}
    onChange={event => {
      const entered = event.currentTarget.value;
      const date = parse(entered);
      setText(entered);
      onChange(date);
      event.currentTarget.setCustomValidity(entered.trim() && !date ? 'Enter a valid date, for example 22 Apr 1978.' : '');
    }}
    onBlur={() => { if (value) setText(display(value)); }}
  />;
}
