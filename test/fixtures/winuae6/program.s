; Program debugged by winuae6Integration.test.ts: the test uses the line numbers
; Build: node build.js <folder of vasmm68k_mot and vlink>
;
;
        section code,code
start:
        moveq   #0,d0
        moveq   #0,d2
loop:
        bsr.w   outer
        lea     counter,a0
        addq.w  #1,(a0)
        tst.w   crash
        beq.s   loop
        lea     1.w,a1
        move.w  (a1),d3
        rts
outer:
        addq.l  #1,d0
        jsr     inner
        nop
        rts
inner:
        addq.l  #1,d2
        rts

        section data,data
counter:
        dc.w    0
crash:
        dc.w    0
