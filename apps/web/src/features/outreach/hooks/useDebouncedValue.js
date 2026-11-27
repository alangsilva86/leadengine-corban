import { useEffect, useState } from 'react';

/** Valor que só muda depois de `delay` ms sem novas alterações. */
export const useDebouncedValue = (value, delay = 400) => {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
};

export default useDebouncedValue;
