Pod::Spec.new do |spec|
  spec.name = 'OCWInbox'
  spec.version = '0.1.0'
  spec.summary = 'First-party OCW inbox transport and window privacy.'
  spec.description = spec.summary
  spec.homepage = 'https://github.com/VictorMinemu/open-collaborative-ai-workspace'
  spec.license = 'AGPL-3.0-only'
  spec.author = 'OCW contributors'
  spec.source = { :path => '.' }
  spec.platform = :ios, '16.4'
  spec.swift_version = '5.9'
  spec.static_framework = true
  spec.dependency 'ExpoModulesCore'
  spec.source_files = '**/*.swift'
  spec.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
