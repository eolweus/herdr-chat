import CryptoKit
import Foundation

// herdr-se <key file> create | pub | sign (message on stdin) | ecdh <peer SPKI, base64>
// The key file holds the enclave's wrapped keys, which only this Mac's Secure Enclave can use.

struct Stored: Codable { var sign: String; var box: String }
typealias Keys = (sign: SecureEnclave.P256.Signing.PrivateKey, box: SecureEnclave.P256.KeyAgreement.PrivateKey)

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write("herdr-se: \(msg)\n".data(using: .utf8)!)
  exit(1)
}

func load(_ file: String) -> Keys {
  guard let data = FileManager.default.contents(atPath: file), let s = try? JSONDecoder().decode(Stored.self, from: data),
        let sd = Data(base64Encoded: s.sign), let bd = Data(base64Encoded: s.box) else { fail("no key at \(file)") }
  do {
    return (try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: sd), try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: bd))
  } catch { fail("the Secure Enclave refused the key: \(error)") }
}

func pub(_ k: Keys) -> String {
  "{\"sign\":\"\(k.sign.publicKey.derRepresentation.base64EncodedString())\",\"box\":\"\(k.box.publicKey.derRepresentation.base64EncodedString())\"}"
}

func create(_ file: String) {
  guard SecureEnclave.isAvailable else { fail("this Mac has no Secure Enclave") }
  if FileManager.default.fileExists(atPath: file) { fail("\(file) exists") }
  do {
    // Usable after the first unlock since boot, so the engine keeps working while the screen is locked; no Touch ID.
    var err: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &err) else { fail("couldn't make the key's access control: \(String(describing: err))") }
    let k: Keys = (try SecureEnclave.P256.Signing.PrivateKey(accessControl: access), try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access))
    let json = try JSONEncoder().encode(Stored(sign: k.sign.dataRepresentation.base64EncodedString(), box: k.box.dataRepresentation.base64EncodedString()))
    guard FileManager.default.createFile(atPath: file, contents: json, attributes: [.posixPermissions: 0o600]) else { fail("can't write \(file)") }
    print(pub(k))
  } catch { fail("couldn't make keys in the Secure Enclave: \(error)") }
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: herdr-se <key file> create | pub | sign | ecdh <peer>") }
switch args[2] {
case "create":
  create(args[1])
case "pub":
  print(pub(load(args[1])))
case "sign":
  let k = load(args[1])
  do { print(try k.sign.signature(for: FileHandle.standardInput.readDataToEndOfFile()).derRepresentation.base64EncodedString()) } catch { fail("sign: \(error)") }
case "ecdh" where args.count == 4:
  let k = load(args[1])
  guard let d = Data(base64Encoded: args[3]), let peer = try? P256.KeyAgreement.PublicKey(derRepresentation: d) else { fail("bad peer key") }
  do { print(try k.box.sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }.base64EncodedString()) } catch { fail("ecdh: \(error)") }
default:
  fail("unknown command \(args[2])")
}
