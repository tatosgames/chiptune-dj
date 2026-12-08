.section .boot,"ax"
.arm
.global _start
_start:
  ldr r0, =__load
  ldr r1, =0x03000000
  ldr r2, =__iwram_end
1: cmp r1, r2
  ldrlo r3, [r0], #4
  strlo r3, [r1], #4
  blo 1b
  ldr sp, =0x03007f00
  ldr r0, =main
  bx r0
.ltorg
