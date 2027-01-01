#!/usr/bin/env bash
# Runs the adapter tests against throwaway Docker databases, removed on exit.
#   npm run test:adapters                        every database
#   npm run test:adapters mysql mongodb          only these
#   npm run test:adapters postgres -- -t 'text'  other arguments go to Vitest
# PostgreSQL also covers the Drizzle and Prisma adapters.
set -euo pipefail

databases=()
while [[ ${1:-} =~ ^(postgres|mysql|mongodb)$ ]]; do
  databases+=("$1")
  shift
done
[ ${#databases[@]} -gt 0 ] || databases=(postgres mysql mongodb)

containers=()
cleanup() {
  status=$?
  for container in "${containers[@]}"; do
    [ "$status" -eq 0 ] || docker logs --tail 30 "$container" || true
    docker rm -fv "$container" >/dev/null || true
  done
}
trap cleanup EXIT

# start <port> <docker run arguments...>: sets $container and $address
start() {
  port=$1
  shift
  container=$(docker run -d -p "127.0.0.1::$port" "$@")
  containers+=("$container")
  address=$(docker port "$container" "$port/tcp" | head -n 1)
}

# wait_for <command...>: retries in the last started container
wait_for() {
  for _ in $(seq 1 120); do
    if docker exec "$container" "$@" >/dev/null 2>&1; then
      return
    fi
    sleep 0.5
  done
  echo "Database did not become ready: $*" >&2
  exit 1
}

for database in "${databases[@]}"; do
  case $database in
    postgres)
      start 5432 -e POSTGRES_PASSWORD=bat postgres:18-alpine
      # Over TCP: the image's setup server listens on the socket only.
      wait_for pg_isready -h 127.0.0.1 -U postgres
      export BAT_TEST_POSTGRES_URL="postgres://postgres:bat@$address/postgres"
      ;;
    mysql)
      start 3306 -e MYSQL_ROOT_PASSWORD=bat mysql:8.4
      wait_for mysql -h 127.0.0.1 -pbat -e 'select 1'
      export BAT_TEST_MYSQL_URL="mysql://root:bat@$address/mysql"
      ;;
    mongodb)
      # Transactions need a replica set.
      start 27017 mongo:8.2 --replSet rs0 --bind_ip_all
      wait_for mongosh --quiet --eval \
        'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] })'
      wait_for mongosh --quiet --eval 'if (!db.hello().isWritablePrimary) quit(1)'
      export BAT_TEST_MONGODB_URL="mongodb://$address/?replicaSet=rs0&directConnection=true"
      ;;
  esac
done

npx vitest run --config vitest.adapters.config.ts "$@"
