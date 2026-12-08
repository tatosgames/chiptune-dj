/* Test song for the GSF decoder (original, CC0): all six Game Boy Advance sound channels at once.
   Build: see tests/fixtures/gsf.ts. */
typedef unsigned int u32; typedef unsigned short u16; typedef signed char s8; typedef int s32;
#define REG16(a) (*(volatile u16*)(a))
#define REG32(a) (*(volatile u32*)(a))
#ifndef VOICES
#define VOICES 8
#endif
#ifndef RATE_RELOAD
#define RATE_RELOAD 532   /* 16777216/31536 */
#endif
#define FRAME 528
static s8 wave[256];
static s8 bufA[FRAME*2] __attribute__((aligned(4), section(".ewram")));
static s8 bufB[FRAME*2] __attribute__((aligned(4), section(".ewram")));
static u32 phase[VOICES], step[VOICES]; static s32 vol[VOICES];
static u32 seed = 12345;
static u32 rnd(void){ seed = seed*1103515245u+12345u; return seed>>8; }
static void dma_start(void){
  REG16(0x40000C6)=0; REG16(0x40000D2)=0;
  REG32(0x40000BC)=(u32)bufA; REG32(0x40000C0)=0x40000A0; REG16(0x40000C6)=0xB640;
  REG32(0x40000C8)=(u32)bufB; REG32(0x40000CC)=0x40000A4; REG16(0x40000D2)=0xB640;
}
void main(void){
  for(int i=0;i<256;i++){ int t=i<128? i*2-128 : 383-i*2; wave[i]=(s8)(t/2 + ((i*7)&31)-16); }
  REG16(0x4000084)=0x80;             /* master on */
  REG16(0x4000080)=0xFF77;           /* PSG 1-4 both sides, full vol */
  REG16(0x4000082)=0x330E | 0x8800;  /* PSG 100%; Direct Sound A and B 100%, both to left and right; reset FIFOs */
  REG16(0x4000062)=0xF080; REG16(0x4000064)=0x8600;  /* ch1 */
  REG16(0x4000068)=0xF040; REG16(0x400006C)=0x8700;  /* ch2 */
  REG16(0x4000070)=0x40; for(int i=0;i<8;i++) REG16(0x4000090+i*2)=0x37F1^(i*0x1111);
  REG16(0x4000070)=0x80; REG16(0x4000072)=0x2000; REG16(0x4000074)=0x8500; /* ch3 */
  REG16(0x4000078)=0xF000; REG16(0x400007C)=0x8021;  /* ch4 noise */
  REG16(0x4000100)=65536-RATE_RELOAD; REG16(0x4000102)=0x80; /* timer0 */
  for(int v=0;v<VOICES;v++){ step[v]=0x8000+(rnd()&0x3ffff); vol[v]=16+(rnd()&15); phase[v]=0; }
  int half=0, frameCount=0;
  dma_start();
  for(;;){
    while(REG16(0x4000006)!=160){}   /* wait vblank by polling VCOUNT (busy CPU) */
    if(++half==2){ half=0; dma_start(); }
    s8 *a=bufA+half*FRAME, *b=bufB+half*FRAME;
    for(int i=0;i<FRAME;i++){
      s32 l=0,r=0;
      for(int v=0;v<VOICES;v++){ phase[v]+=step[v]; s32 s=wave[(phase[v]>>16)&255]*vol[v]; if(v&1) r+=s; else l+=s; }
      l>>=6; r>>=6; if(l>127)l=127; if(l<-128)l=-128; if(r>127)r=127; if(r<-128)r=-128;
      a[i]=(s8)l; b[i]=(s8)r;
    }
    if(((++frameCount)&15)==0){ int v=rnd()%VOICES; step[v]=0x8000+(rnd()&0x3ffff);
      REG16(0x4000064)=0x8000|(rnd()&0x7ff); REG16(0x400006C)=0x8000|(rnd()&0x7ff); }
    while(REG16(0x4000006)==160){}
  }
}
