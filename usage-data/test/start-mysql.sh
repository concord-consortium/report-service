#!/usr/bin/env bash
# Starts a throwaway MySQL with a test CA and a server certificate naming
# usage-data-mysql and localhost, loads the fixture, and prints the variables the tests
# read. MYSQL_TEST_UNNAMED_HOST is the container's own address, which the certificate
# doesn't name; MariaDB 11 clients skip hostname checks for 127.0.0.1, so it can't be that.
# Usage: test/start-mysql.sh [8.0|8.4] ; stop with test/stop-mysql.sh
set -euo pipefail
VERSION=${1:-8.4}
HERE=$(cd "$(dirname "$0")" && pwd)
CERTS=${USAGE_DATA_TEST_CERTS:-$HERE/.certs}
NAME=usage-data-mysql
rm -rf "$CERTS"; mkdir -p "$CERTS"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$CERTS/ca.key" -out "$CERTS/ca.pem" -days 2 -subj /CN=usage-data-test-ca 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout "$CERTS/server-key.pem" -out "$CERTS/server.csr" -subj "/CN=$NAME" 2>/dev/null
printf 'subjectAltName=DNS:%s,DNS:localhost\n' "$NAME" > "$CERTS/ext"
openssl x509 -req -in "$CERTS/server.csr" -CA "$CERTS/ca.pem" -CAkey "$CERTS/ca.key" -CAcreateserial \
  -out "$CERTS/server-cert.pem" -days 2 -extfile "$CERTS/ext" 2>/dev/null
chmod 644 "$CERTS"/*.pem
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p 127.0.0.1:33306:3306 -e MYSQL_ROOT_PASSWORD=root -v "$CERTS:/certs:ro" "mysql:$VERSION" \
  --ssl-ca=/certs/ca.pem --ssl-cert=/certs/server-cert.pem --ssl-key=/certs/server-key.pem >/dev/null
for _ in $(seq 90); do
  docker logs "$NAME" 2>&1 | grep -q 'port: 3306  MySQL Community Server' && break
  sleep 2
done
docker exec -i "$NAME" mysql -uroot -proot < "$HERE/fixtures/mysql-schema.sql" 2>/dev/null
docker exec -i "$NAME" mysql -uroot -proot < "$HERE/fixtures/mysql-fixture.sql" 2>/dev/null
docker exec -i "$NAME" mysql -uroot -proot 2>/dev/null <<'SQL'
CREATE USER 'reader'@'%' IDENTIFIED BY 'p"w\\x';
GRANT SELECT ON portal.* TO 'reader'@'%';
SQL
UNNAMED=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$NAME")
printf 'export MYSQL_TEST_HOST=localhost MYSQL_TEST_PORT=33306 MYSQL_TEST_CA=%q MYSQL_TEST_UNNAMED_HOST=%s\n' "$CERTS/ca.pem" "$UNNAMED"
