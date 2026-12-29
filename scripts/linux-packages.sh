#!/usr/bin/env bash
# Build from the tested executable. Extract both formats and verify their payloads.
set -euo pipefail
version=$(target/release/inferbench --version | awk '{print $2}')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $(uname -m) == x86_64 ]]
stage=$(mktemp -d)
packages="$PWD/target/packages"
mkdir -p "$packages" "$stage/deb/DEBIAN" "$stage/rpm/SOURCES"
install -Dm755 target/release/inferbench "$stage/deb/usr/bin/inferbench"
cp target/release/inferbench "$stage/rpm/SOURCES/"
cat > "$stage/deb/DEBIAN/control" <<EOF
Package: inferbench
Version: $version
Architecture: amd64
Maintainer: InferBench <Raizudeen-tech@users.noreply.github.com>
Depends: libc6 (>= 2.39), libgcc-s1, ca-certificates
Description: Benchmark deployed language models with a CLI and local dashboard
EOF
deb="inferbench-$version-linux-x64.deb"
rpm="inferbench-$version-linux-x64.rpm"
dpkg-deb --root-owner-group --build "$stage/deb" "$packages/$deb"
cat > "$stage/inferbench.spec" <<EOF
%global debug_package %{nil}
%global __os_install_post %{nil}
Name: inferbench
Version: $version
Release: 1
Summary: Benchmark deployed language models
License: LicenseRef-InferBench
URL: https://github.com/Raizudeen-tech/InferBench
Source0: inferbench
Requires: ca-certificates
%description
CLI and local dashboard for benchmarking deployed language models.
%install
install -Dm755 %{SOURCE0} %{buildroot}/usr/bin/inferbench
%files
/usr/bin/inferbench
EOF
rpmbuild --define "_topdir $stage/rpm" -bb "$stage/inferbench.spec"
cp "$stage"/rpm/RPMS/x86_64/*.rpm "$packages/$rpm"
dpkg-deb -x "$packages/$deb" "$stage/test-deb"
mkdir "$stage/test-rpm"
(cd "$stage/test-rpm" && rpm2cpio "$packages/$rpm" | cpio -id)
for format in deb rpm; do
  binary="$stage/test-$format/usr/bin/inferbench"
  cmp target/release/inferbench "$binary"
  INFERBENCH_HOME="$stage/home-$format" "$binary" doctor
done
(cd "$packages" && sha256sum "$deb" > "$deb.sha256" && sha256sum "$rpm" > "$rpm.sha256")
