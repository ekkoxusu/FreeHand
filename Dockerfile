FROM python:3.12-slim

# Toolchain layer before app copy so app changes reuse the installed toolchain.
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git procps unzip jq ripgrep \
      postgresql-client default-mysql-client \
      openjdk-21-jdk maven nodejs npm \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public \
      -o /etc/apt/keyrings/adoptium.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/adoptium.asc] https://packages.adoptium.net/artifactory/deb trixie main" \
      > /etc/apt/sources.list.d/adoptium.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends temurin-8-jdk \
 && rm -rf /var/lib/apt/lists/* \
 && update-alternatives --set java /usr/lib/jvm/java-21-openjdk-amd64/bin/java \
 && update-alternatives --set javac /usr/lib/jvm/java-21-openjdk-amd64/bin/javac \
 && pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple \
      openpyxl==3.1.5 uv==0.12.5

# Default JDK is 21; Java 8 is available at /usr/lib/jvm/temurin-8-jdk-amd64.
ENV JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64

COPY app /src
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple /src

# FreeHand home (config, auth, sessions) lives in a volume, not in the image.
ENV FREEHAND_HOME=/freehand-home
RUN mkdir -p /freehand-home /work && chmod 777 /freehand-home /work
WORKDIR /work

ENTRYPOINT ["freehand"]
