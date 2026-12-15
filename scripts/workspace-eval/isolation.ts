import { dlopen, FFIType, ptr } from 'bun:ffi'

/** Linux only. The worker must seal every thread before importing any harness code. */
export function sealWorker() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Unsupported worker boundary')
  const lib = dlopen('/lib/x86_64-linux-gnu/libseccomp.so.2', {
    seccomp_init: { args: [FFIType.u32], returns: FFIType.ptr },
    seccomp_attr_set: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
    seccomp_syscall_resolve_name: { args: [FFIType.cstring], returns: FFIType.i32 },
    seccomp_rule_add: { args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
    seccomp_rule_add_array: {
      args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    seccomp_load: { args: [FFIType.ptr], returns: FFIType.i32 },
    seccomp_release: { args: [FFIType.ptr], returns: FFIType.void },
  })
  const SCMP_ACT_ALLOW = 0x7fff0000
  const SCMP_ACT_EPERM = 0x00050001
  const SCMP_FLTATR_CTL_TSYNC = 4
  const filter = lib.symbols.seccomp_init(SCMP_ACT_ALLOW)
  if (!filter) throw new Error('Worker filter unavailable')
  try {
    if (lib.symbols.seccomp_attr_set(filter, SCMP_FLTATR_CTL_TSYNC, 1) !== 0)
      throw new Error('Worker filter unavailable')
    // The only inherited non-stdio transport is the existing parent IPC channel. No networking,
    // shelling out, process-memory reads, or duplicate descriptors borrowed from other processes.
    for (const syscall of [
      'socketpair',
      'connect',
      'io_uring_setup',
      'io_uring_enter',
      'io_uring_register',
      'execve',
      'execveat',
      'ptrace',
      'process_vm_readv',
      'process_vm_writev',
      'pidfd_getfd',
    ]) {
      const id = lib.symbols.seccomp_syscall_resolve_name(`${syscall}\0`)
      if (id < 0 || lib.symbols.seccomp_rule_add(filter, SCMP_ACT_EPERM, id, 0) !== 0)
        throw new Error('Worker filter unavailable')
    }
    // A pinned Core import initializes a local owner listener. Allow Unix stream sockets for
    // that disposable directory, but no connects or Unix datagram/seqpacket sends.
    const socket = lib.symbols.seccomp_syscall_resolve_name('socket\0')
    const denySocket = (arg: number, op: number, a: bigint, b: bigint) => {
      // struct scmp_arg_cmp { unsigned arg; enum scmp_compare op; uint64_t datum_a, datum_b; }
      const cmp = new Uint8Array(24)
      const view = new DataView(cmp.buffer)
      view.setUint32(0, arg, true)
      view.setUint32(4, op, true)
      view.setBigUint64(8, a, true)
      view.setBigUint64(16, b, true)
      if (socket < 0 || lib.symbols.seccomp_rule_add_array(filter, SCMP_ACT_EPERM, socket, 1, ptr(cmp)) !== 0) {
        throw new Error('Worker filter unavailable')
      }
    }
    denySocket(0, 1, 1n, 0n) // family != AF_UNIX
    denySocket(1, 7, 15n, 2n) // (type & SOCK_TYPE_MASK) == SOCK_DGRAM
    denySocket(1, 7, 15n, 5n) // (type & SOCK_TYPE_MASK) == SOCK_SEQPACKET
    if (lib.symbols.seccomp_load(filter) !== 0) throw new Error('Worker filter unavailable')
  } finally {
    lib.symbols.seccomp_release(filter)
    lib.close()
  }
}
