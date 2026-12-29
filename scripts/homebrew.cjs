// Run in the directory containing verified release archives.
const fs = require('node:fs')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
const [version, fixture] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected release version')

function archive(platform, indent) {
  const file = 'inferbench-' + version + '-' + (fixture || platform) + '.tar.gz'
  const url = fixture ? pathToFileURL(file).href :
    'https://github.com/Raizudeen-tech/InferBench/releases/download/v' + version + '/' + file
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  return 'url "' + url + '"\n' + ' '.repeat(indent) + 'sha256 "' + hash + '"'
}

fs.writeFileSync('inferbench.rb', `class Inferbench < Formula
  desc "Benchmark deployed language models with a CLI and local dashboard"
  homepage "https://github.com/Raizudeen-tech/InferBench"
  version "${version}"

  on_macos do
    if Hardware::CPU.arm?
      ${archive('macos-arm64', 6)}
    else
      ${archive('macos-x64', 6)}
    end
  end

  on_linux do
    depends_on arch: :x86_64
    ${archive('linux-x64', 4)}
  end

  def install
    bin.install "inferbench"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/inferbench --version")
  end
end
`)
