import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Separator } from '@/components/ui/separator.jsx';

import SuppressionAdd from './SuppressionAdd.jsx';
import SuppressionCheck from './SuppressionCheck.jsx';
import SuppressionImport from './SuppressionImport.jsx';

/**
 * Lista de não contato: vale sempre, mesmo com o início de conversas desligado.
 * `canImport=false` esconde a importação em lote (a API só aceita de administradores).
 */
const SuppressionCard = ({ disabled = false, canImport = true }) => (
  <Card>
    <CardHeader>
      <CardTitle>Lista de não contato</CardTitle>
      <CardDescription>
        Números aqui nunca recebem mensagens que iniciam conversa. Quem responde SAIR entra sozinho
        {canImport ? '; você também pode importar o Não Me Perturbe e listas estaduais.' : '.'}
      </CardDescription>
    </CardHeader>
    <CardContent className="space-y-6">
      <SuppressionCheck disabled={disabled} />
      <Separator />
      <SuppressionAdd disabled={disabled} />
      {canImport ? (
        <>
          <Separator />
          <SuppressionImport disabled={disabled} />
        </>
      ) : null}
    </CardContent>
  </Card>
);

export default SuppressionCard;
