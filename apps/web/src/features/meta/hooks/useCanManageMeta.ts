import { useAuth } from '@/features/auth/AuthProvider.jsx';

/** Escrita só para ADMIN (docs/meta-channels.md §5); SUPERVISOR vê tudo em modo leitura. */
export const useCanManageMeta = () => {
  const { user } = useAuth();
  return user?.role === 'ADMIN';
};

export default useCanManageMeta;
