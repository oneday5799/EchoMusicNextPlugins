package main

import (
	"reflect"
	"testing"
)

func TestOrderAddressesKeepsDefaultRouteFirst(t *testing.T) {
	// Hyper-V 虚拟网卡的 172.x 字典序小于 WLAN 的 192.168.x：全局排序会把它排到最前，
	// 而手机连不上那个地址。
	private := []string{"172.24.64.1", "192.168.6.142"}
	got := orderAddresses("192.168.6.142", private, nil, []string{"2409:8a20::1", "fd48::1"})
	want := []string{"192.168.6.142", "172.24.64.1", "2409:8a20::1", "fd48::1"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("orderAddresses = %v, want %v", got, want)
	}
}

func TestOrderAddressesDedupesAndSkipsEmpty(t *testing.T) {
	got := orderAddresses("10.0.0.2", []string{"10.0.0.1", "10.0.0.2"})
	want := []string{"10.0.0.2", "10.0.0.1"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("orderAddresses = %v, want %v", got, want)
	}
	// 没有默认路由（primary 为空）时不留空地址
	if got := orderAddresses(""); got != nil {
		t.Fatalf("orderAddresses(\"\") = %v, want nil", got)
	}
}
