ENTRY(_start)
SECTIONS {
  . = 0x08000000;
  .boot : { *(.boot) }
  __load = ALIGN(4);
  .iwram 0x03000000 : AT(__load) { *(.text*) *(.rodata*) *(.data*) . = ALIGN(4); }
  __iwram_end = .;
  .bss (NOLOAD) : { *(.bss*) *(COMMON) }
  .ewram 0x02000000 (NOLOAD) : { *(.ewram) }
}
