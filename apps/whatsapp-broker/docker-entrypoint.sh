#!/bin/sh
# Entrypoint do broker WhatsApp. O container começa como root SÓ para acertar o dono do diretório de dados —
# volumes do Railway (e alguns de Docker/Kubernetes) são montados como root, e o usuário `node` não conseguiria
# gravar as credenciais — e então troca para `node` com setpriv: o broker nunca roda como root.
# Rodando já sem privilégio (ex.: `docker run --user node`), só executa o comando.
set -eu

if [ "$(id -u)" = "0" ]; then
  data_dir="${BROKER_DATA_DIR:-/data}"
  node_uid="$(id -u node)"
  node_gid="$(id -g node)"
  mkdir -p "$data_dir"
  if [ "$(stat -c %u "$data_dir")" != "$node_uid" ]; then
    chown -R "$node_uid:$node_gid" "$data_dir"
  fi
  chmod 700 "$data_dir"
  exec setpriv --reuid="$node_uid" --regid="$node_gid" --init-groups -- "$@"
fi

exec "$@"
