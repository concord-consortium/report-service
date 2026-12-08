FROM debian:trixie-slim

ARG DUCKDB_VERSION=v2.0.1
ARG DUCKDB_SHA256=b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca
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

RUN curl -fsSL -o /tmp/duckdb.tar.gz \
      "https://github.com/duckdb/duckdb/releases/download/${DUCKDB_VERSION}/duckdb-cli-linux-amd64.tar.gz" \
    && echo "${DUCKDB_SHA256}  /tmp/duckdb.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/duckdb.tar.gz -C /usr/local/bin duckdb \
    && chmod +x /usr/local/bin/duckdb \
    && rm /tmp/duckdb.tar.gz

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
