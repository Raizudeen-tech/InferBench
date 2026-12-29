class Inferbench < Formula
  desc "Benchmark deployed language models with a CLI and local dashboard"
  homepage "https://github.com/Raizudeen-tech/InferBench"
  version "0.4.0"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-macos-arm64.tar.gz"
      sha256 "5ca6992eb0867e6b31dda638913931b182b387ea844b8c39f0a728e186362bc3"
    else
      url "https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-macos-x64.tar.gz"
      sha256 "bc9ca5731842b85a36aa073efd070631e0a3e316304464d4fbf122e5cb51e8b6"
    end
  end

  on_linux do
    depends_on arch: :x86_64
    url "https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-linux-x64.tar.gz"
    sha256 "7c80a6ed46fe60c9c19c9f38a3e59b0c5841f0334f3dd2aa7a99abae602b05d5"
  end

  def install
    bin.install "inferbench"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/inferbench --version")
  end
end
