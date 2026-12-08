FROM debian:trixie-slim

ARG DUCKDB_VERSION=v1.5.5
ARG DUCKDB_SHA256=08c0ca117111fcede14239d0093792352befdc174218c344d232c13279643d05
ARG IMAGE_TAG=dev

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    unzip \
    openssl \
    python3 \
    mariadb-client \
    pigz \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o /tmp/duckdb.zip \
      "https://github.com/duckdb/duckdb/releases/download/${DUCKDB_VERSION}/duckdb_cli-linux-amd64.zip" \
    && echo "${DUCKDB_SHA256}  /tmp/duckdb.zip" | sha256sum -c - \
    && unzip -q /tmp/duckdb.zip -d /usr/local/bin \
    && chmod +x /usr/local/bin/duckdb \
    && rm /tmp/duckdb.zip

RUN curl -fsSL -o /tmp/awscliv2.zip "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install \
    && rm -rf /tmp/aws /tmp/awscliv2.zip

WORKDIR /app

RUN curl -fsSL -o /app/rds-ca.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
    && test "$(openssl storeutl -noout -certs /app/rds-ca.pem | grep -c '^[0-9]*: Certificate')" -ge 1

COPY src/ /app/

ENV IMAGE_TAG=${IMAGE_TAG}

CMD ["python3", "/app/usage_data.py"]
